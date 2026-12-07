import { createHash, timingSafeEqual } from "node:crypto";

import { createBullBoard } from "@bull-board/api";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { ElysiaAdapter } from "@bull-board/elysia";
import {
	getAllSentinelQueues,
	getQueueJobState,
	isAdminQueueName,
	type SentinelQueue,
} from "@sentinel/queue";
import { Elysia } from "elysia";

import { env } from "../config/env";
import { authPlugin, type AuthUser } from "../middleware/auth";

/**
 * Bull Board queue administration, mounted at `/admin/queues`.
 *
 * Why Bull Board: the spike (½-day budget in the task) verified that the
 * official `@bull-board/elysia` adapter (9.14.0, peer `elysia ^1.1.0`)
 * serves correctly on this stack — dashboard HTML/statics, per-queue job
 * lists and single-job inspection, and single-job retry against a
 * deliberately failed job — so no Hono/fetch shim or hand-rolled UI was
 * needed. The zero-dependency fallback CLI lives in
 * `scripts/queue-admin.ts` and shares the `@sentinel/queue` admin core
 * with this mount, for hosts where the board is not enabled.
 *
 * Exposure rules (the spike showed Bull Board's own `readOnlyMode` is a
 * UI affordance only — its handlers happily execute pause/empty/
 * obliterate/add-job when called directly):
 *
 * - Disabled by default. `QUEUE_ADMIN_ENABLED=true` is required for the
 *   routes to be mounted at all (see `src/app.ts`); when disabled there
 *   is no behaviour change.
 * - Served on its own subdomain (`QUEUE_ADMIN_HOST`, e.g.
 *   `bull.ayodeji.name.ng`, routed to this service by the host-level
 *   reverse proxy — that proxy config lives on the server, not in this
 *   repo). When a host is configured the board answers 404 on every
 *   other host, whatever the credentials; the subdomain root (`/`)
 *   redirects to the board path, while `/` on any other host is
 *   untouched (dashboards keep serving from there).
 * - Auth is custom, deliberately: Bull Board ships no login (only
 *   `handlerHooks.before`/visibility-guard extension points, which this
 *   guard effectively replaces), and Beszel's accounts are internal to
 *   its own PocketBase hub — Beszel is an OAuth *client*, not an SSO
 *   provider other apps can delegate login to. Every request, reads
 *   included, must present either:
 *   - an admin/owner Sentinel session (`authPlugin` resolves the
 *     `session` cookie; the same predicate the capital admin routes
 *     use), or
 *   - HTTP Basic (`QUEUE_ADMIN_USERNAME` + `QUEUE_ADMIN_TOKEN`) or a
 *     Bearer token — the credential that works on the board's own
 *     subdomain, where the `*.blasted-labs.tech` dashboard session
 *     cookie is never sent. An empty token disables this path.
 * - Server-side, the board is read-only except for retrying *one failed
 *   job*: `isQueueAdminRequestAllowed` admits GET/HEAD/OPTIONS plus
 *   exactly `PUT /admin/queues/api/queues/:queueName/:jobId/retry`, and
 *   everything else Bull Board offers (pause/resume, empty, obliterate,
 *   clean, promote, add job, update-data, concurrency/rate-limit, job
 *   schedulers, retry-all) is refused with 403 before it reaches a
 *   handler. Retry additionally requires a same-origin `Origin` when one
 *   is sent (CSRF defence in depth on the session cookie, which is
 *   `SameSite=Lax`) and the job must currently be in the `failed` state —
 *   completed jobs are never re-run (see `@sentinel/queue` admin core).
 */

/** Mount path of the board. Kept outside `/v2`: Bull Board owns this tree. */
export const QUEUE_ADMIN_PATH = "/admin/queues";

/** `PUT <path>/api/queues/:queueName/:jobId/retry` — single-job retry only. */
const RETRY_ROUTE = /^\/admin\/queues\/api\/queues\/([^/]+)\/([^/]+)\/retry$/;

function parseRetryRoute(
	pathname: string,
): { queueName: string; jobId: string } | null {
	const match = RETRY_ROUTE.exec(pathname);
	if (!match) return null;
	const [, rawQueueName, rawJobId] = match;
	if (rawQueueName === undefined || rawJobId === undefined) return null;
	try {
		return {
			queueName: decodeURIComponent(rawQueueName),
			jobId: decodeURIComponent(rawJobId),
		};
	} catch {
		return null;
	}
}

/**
 * Whether this board request may proceed past the guard, assuming the
 * caller is already an authenticated admin. Pure and exported for tests.
 */
export function isQueueAdminRequestAllowed(
	method: string,
	pathname: string,
): boolean {
	const verb = method.toUpperCase();
	if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return true;
	return verb === "PUT" && RETRY_ROUTE.test(pathname);
}

/**
 * The existing admin predicate (mirrors the capital routes' owner check):
 * an `owner`/`admin` session role, or the configured Discord owner id.
 */
export function isQueueAdminUser(
	user: Pick<AuthUser, "role" | "discordId"> | null,
): boolean {
	if (!user) return false;
	if (user.role === "owner" || user.role === "admin") return true;
	return Boolean(env.DISCORD_USER_ID) && user.discordId === env.DISCORD_USER_ID;
}

/** Whether the board should be mounted at all (see `QUEUE_ADMIN_ENABLED`). */
export function isQueueAdminEnabled(): boolean {
	return env.QUEUE_ADMIN_ENABLED;
}

/**
 * The host a request arrived on, mirroring the swagger domain filter:
 * `Host` header first, then `X-Forwarded-Host` (host-level proxies),
 * then the request URL. Port-stripped and lowercased.
 *
 * Security note: every input here is client-controlled on the published
 * port (a client can send any `Host`/`X-Forwarded-Host` it likes), so the
 * host gate built on this is NOT an authentication boundary — it only
 * keeps the board from being mounted on the wrong virtual host by
 * accident. The token/admin-session check in the request guard is the
 * real gate; do not rely on the host check to protect the board from a
 * client that knows the configured host name.
 */
export function resolveRequestHost(request: Request): string {
	const hostHeader = request.headers.get("host") ?? "";
	const forwardedHost = request.headers.get("x-forwarded-host") ?? "";
	let urlHostname = "";
	try {
		urlHostname = new URL(request.url).hostname;
	} catch {
		// Ignore invalid URL
	}
	return (
		hostHeader.split(":")[0] ||
		forwardedHost.split(":")[0] ||
		urlHostname
	).toLowerCase();
}

/** Whether `requestHost` may be served the board under `configuredHost`. */
export function isQueueAdminHostAllowed(
	requestHost: string,
	configuredHost: string,
): boolean {
	if (!configuredHost) return true;
	return requestHost.toLowerCase() === configuredHost.toLowerCase();
}

function secretEqual(provided: string, expected: string): boolean {
	// Hash both sides so `timingSafeEqual` always sees equal-length
	// buffers, whatever the provided credential's length.
	const providedHash = createHash("sha256").update(provided).digest();
	const expectedHash = createHash("sha256").update(expected).digest();
	return timingSafeEqual(providedHash, expectedHash);
}

/**
 * Whether an `Authorization` header presents the configured token
 * credential: HTTP Basic with `username`/`token`, or `Bearer <token>`.
 * An empty configured token disables token auth entirely. Pure and
 * exported for tests.
 */
export function isValidQueueAdminToken(
	authorization: string | null,
	credentials: { token: string; username: string },
): boolean {
	if (!authorization || !credentials.token) return false;

	const basic = /^Basic\s+(.+)$/i.exec(authorization);
	if (basic?.[1]) {
		let decoded = "";
		try {
			decoded = Buffer.from(basic[1], "base64").toString("utf8");
		} catch {
			return false;
		}
		const separator = decoded.indexOf(":");
		if (separator === -1) return false;
		const usernameOk = secretEqual(
			decoded.slice(0, separator),
			credentials.username,
		);
		const passwordOk = secretEqual(
			decoded.slice(separator + 1),
			credentials.token,
		);
		return usernameOk && passwordOk;
	}

	const bearer = /^Bearer\s+(.+)$/i.exec(authorization);
	if (bearer?.[1]) {
		return secretEqual(bearer[1].trim(), credentials.token);
	}

	return false;
}

export interface QueueAdminDeps {
	/**
	 * Queue instances to administer, keyed by queue name. Defaults to every
	 * registered queue ({@link getAllSentinelQueues}); tests inject fakes.
	 * Names outside the `@sentinel/queue` registry are never administered:
	 * the retry guard only resolves registered names.
	 */
	queues?: Record<string, SentinelQueue>;
	/**
	 * Host gate for the board (see `QUEUE_ADMIN_HOST`). Defaults to the
	 * env value; tests inject a literal host.
	 */
	host?: string;
	/** Token-auth secret (see `QUEUE_ADMIN_TOKEN`). Defaults to env. */
	token?: string;
	/** Token-auth username (see `QUEUE_ADMIN_USERNAME`). Defaults to env. */
	username?: string;
}

/**
 * Build the queue-admin routes. Async because the Elysia adapter collects
 * the board's static assets before its plugin can be registered; callers
 * that mount this at startup (only when enabled) await it once.
 */
export async function createQueueAdminRoutes(
	deps: QueueAdminDeps = {},
): Promise<Elysia> {
	const queues = deps.queues ?? getAllSentinelQueues();
	const configuredHost = deps.host ?? env.QUEUE_ADMIN_HOST;
	const tokenCredentials = {
		token: deps.token ?? env.QUEUE_ADMIN_TOKEN,
		username: deps.username ?? env.QUEUE_ADMIN_USERNAME,
	};

	const serverAdapter = new ElysiaAdapter({
		prefix: QUEUE_ADMIN_PATH,
		basePath: `${QUEUE_ADMIN_PATH}/`,
	});
	// The adapter constructor's queue type is BullMQ's unparameterised
	// `Queue`; the board is generic-agnostic (it drives jobs through
	// `toJSON()`/BullMQ methods), while our envelope generics are a
	// compile-time contract for producers/consumers. Deriving the type
	// from the constructor also avoids a direct `bullmq` dependency here.
	type BullAdapterQueue = ConstructorParameters<typeof BullMQAdapter>[0];
	// `allowCompletedRetries` is honoured by the adapter at runtime (it
	// forwards options to its base class) but missing from its published
	// constructor options type; intersect it back in for the UI flag. The
	// server-side guard above is what actually enforces failed-only retry.
	type BullAdapterOptions = NonNullable<
		ConstructorParameters<typeof BullMQAdapter>[1]
	> & { allowCompletedRetries?: boolean };
	const adapterOptions: BullAdapterOptions = {
		allowRetries: true,
		allowCompletedRetries: false,
	};
	createBullBoard({
		queues: Object.entries(queues).map(
			([, queue]) =>
				new BullMQAdapter(queue as unknown as BullAdapterQueue, adapterOptions),
		),
		serverAdapter,
		options: { uiConfig: { boardTitle: "Sentinel Queues" } },
	});
	const boardPlugin = await serverAdapter.registerPlugin();

	// Guard order matters in Elysia: hooks apply to routes registered
	// after them (including those contributed by a later `.use()`), so the
	// auth/allowlist guard sits between the session derive and the board
	// plugin. Verified against the real Bull Board plugin in tests.
	return (
		new Elysia({ name: "queueAdmin" })
			// Root-of-subdomain entrypoint: on the configured board host,
			// `/` (and the slash-less board path) redirect to the board
			// itself, so https://bull.ayodeji.name.ng lands on the dashboard.
			// Global `onRequest` so this fires ahead of the SPA catch-all
			// regardless of mount order; on any other host — or whenever no
			// host is configured (dev) — it does nothing and `/` keeps
			// serving whatever it served before.
			.onRequest(({ request }) => {
				if (request.method !== "GET" && request.method !== "HEAD") {
					return;
				}
				const url = new URL(request.url);
				const redirectToBoard = () =>
					new Response(null, {
						status: 302,
						headers: { location: QUEUE_ADMIN_PATH + "/" },
					});
				if (url.pathname === QUEUE_ADMIN_PATH) {
					return redirectToBoard();
				}
				if (
					url.pathname === "/" &&
					configuredHost &&
					isQueueAdminHostAllowed(resolveRequestHost(request), configuredHost)
				) {
					return redirectToBoard();
				}
			})
			.use(authPlugin)
			.onBeforeHandle(async ({ user, request, set }) => {
				// Host gate first: on its own subdomain the board is the only
				// thing this service exposes; everywhere else it does not
				// exist, whatever credentials are presented. This is a
				// mounting/exposure check, not the security gate — the Host
				// header is spoofable on the published port (see
				// `resolveRequestHost`); the token/admin-session check below
				// is what actually authenticates board access.
				const requestHost = resolveRequestHost(request);
				if (!isQueueAdminHostAllowed(requestHost, configuredHost)) {
					set.status = 404;
					return { success: false, error: "Not found." };
				}

				const tokenAdmin = isValidQueueAdminToken(
					request.headers.get("authorization"),
					tokenCredentials,
				);
				if (!tokenAdmin) {
					if (!user) {
						set.status = 401;
						if (tokenCredentials.token) {
							set.headers["www-authenticate"] =
								'Basic realm="Sentinel Queues", charset="UTF-8"';
						}
						return { success: false, error: "Unauthorized" };
					}
					if (!isQueueAdminUser(user)) {
						set.status = 403;
						return {
							success: false,
							error:
								"Forbidden: admin access required for queue administration.",
						};
					}
				}

				const url = new URL(request.url);
				if (!isQueueAdminRequestAllowed(request.method, url.pathname)) {
					set.status = 403;
					return {
						success: false,
						error:
							"The queue board is read-only except for retrying a single failed job.",
					};
				}

				const retry = parseRetryRoute(url.pathname);
				if (!retry && request.method.toUpperCase() === "PUT") {
					// The allowlist admitted this as a retry, so a null parse
					// means malformed percent-encoding in the job id.
					set.status = 400;
					return { success: false, error: "Malformed retry request." };
				}
				if (retry) {
					const origin = request.headers.get("origin");
					// CSRF: session auth rides an ambient cookie, so a
					// cross-site page can trigger this retry with the
					// victim's credentials attached. Browsers always send
					// `Origin` on a PUT/fetch, so a session-authenticated
					// retry without one did not come from our board — refuse
					// it rather than skipping the check. Token auth is
					// exempt from the *missing*-Origin refusal: the
					// Authorization header cannot be set by a cross-origin
					// form, so no-Origin token calls are not CSRF-able.
					// (When an Origin IS sent it must match either way.)
					if (!origin && !tokenAdmin) {
						set.status = 403;
						return {
							success: false,
							error: "Forbidden: queue retry requires an Origin header.",
						};
					}
					if (origin) {
						let originHostname: string | null = null;
						try {
							originHostname = new URL(origin).hostname.toLowerCase();
						} catch {
							originHostname = null;
						}
						if (
							originHostname !== url.hostname.toLowerCase() &&
							originHostname !== requestHost
						) {
							set.status = 403;
							return {
								success: false,
								error: "Forbidden: cross-origin queue retry refused.",
							};
						}
					}

					if (!isAdminQueueName(retry.queueName)) {
						set.status = 404;
						return { success: false, error: "Queue not found." };
					}
					const queue = queues[retry.queueName];
					if (!queue) {
						set.status = 404;
						return { success: false, error: "Queue not found." };
					}
					const current = await getQueueJobState(queue, retry.jobId).catch(
						() => null,
					);
					if (!current) {
						set.status = 404;
						return { success: false, error: "Job not found." };
					}
					if (current.state !== "failed") {
						set.status = 409;
						return {
							success: false,
							error: `Only failed jobs can be retried; this job is ${current.state}.`,
						};
					}
				}
			})
			.use(boardPlugin) as unknown as Elysia
	);
}
