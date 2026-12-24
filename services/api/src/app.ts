import swagger from "@elysiajs/swagger";
import { Elysia } from "elysia";

import { env } from "./config/env";
import { type AuthUser, resolveAuthSession } from "./middleware/auth";
import { clientContextPlugin } from "./middleware/client-context";
import { corsPlugin, isAllowedOrigin } from "./middleware/cors";
import { requestLoggerPlugin } from "./middleware/request-logger";
import { staticSpaPlugin } from "./middleware/static-spa";
import { swaggerDomainFilterPlugin } from "./middleware/swagger-domain-filter";
import { cardRoutes } from "./routes/card";
import { forumSigRoutes } from "./routes/forum-sig";
import { healthRoutes } from "./routes/health";
import {
	createQueueAdminRoutes,
	isQueueAdminEnabled,
} from "./routes/queue-admin";
import { termsRoutes } from "./routes/terms";
import { v1Routes } from "./routes/v1";
import { v2Routes } from "./routes/v2";
import { fetchElimsUsers } from "./routes/v2/elims";
import { wsCapitalRoutes } from "./routes/ws-capital";
import { wsElimsTournamentRoutes } from "./routes/ws-elims-tournament";
import { wsSubversiveWarRoutes } from "./routes/ws-subversive-war";

/**
 * Swagger/OpenAPI (audit M7) exposes the full route inventory. It stays
 * available in development and test, but production serves it only when
 * explicitly opted in with SWAGGER_ENABLED=true (e.g. behind Cloudflare
 * Access on the internal swagger host).
 */
export function isSwaggerEnabled(): boolean {
	return (
		process.env.SWAGGER_ENABLED === "true" || env.NODE_ENV !== "production"
	);
}

/**
 * Resolves the caller's Sentinel session for the public-roster aliases below
 * so the roster handler can redact Discord IDs for anonymous callers. Unlike
 * authPlugin this is only paid on the handful of roster requests.
 */
async function resolveRosterUser(request: Request): Promise<AuthUser | null> {
	const header = request.headers.get("cookie");
	if (!header) return null;

	let token: string | undefined;
	for (const part of header.split(";")) {
		const separator = part.indexOf("=");
		if (separator === -1) continue;
		if (part.slice(0, separator).trim() !== "session") continue;
		const raw = part.slice(separator + 1).trim();
		try {
			token = decodeURIComponent(raw);
		} catch {
			token = raw;
		}
		break;
	}

	if (!token) return null;
	const resolved = await resolveAuthSession(token);
	return resolved.user;
}

const swaggerPlugin = isSwaggerEnabled()
	? swagger({
			documentation: {
				info: {
					title: "Sentinel V2 API Documentation",
					version: "2.0.0",
					description:
						"Scalable backend API serving Sentinel V2 UIs and automation services.",
				},
			},
		})
	: (new Elysia() as unknown as ReturnType<typeof swagger>);

const app = new Elysia()
	.use(corsPlugin)
	.use(clientContextPlugin)
	.use(requestLoggerPlugin)
	.use(swaggerDomainFilterPlugin)
	.use(swaggerPlugin)
	.use(healthRoutes)
	.use(wsCapitalRoutes)
	.use(wsElimsTournamentRoutes)
	.use(wsSubversiveWarRoutes)
	.use(v2Routes)
	.use(v1Routes)
	.get("/users", async ({ query, set, request }) => {
		set.headers["access-control-allow-origin"] = "*";
		set.headers["access-control-allow-methods"] = "GET, OPTIONS";
		set.headers["access-control-allow-headers"] = "*";
		return await fetchElimsUsers(
			query as Record<string, string | undefined>,
			await resolveRosterUser(request),
		);
	})
	.get("/api/users", async ({ query, set, request }) => {
		set.headers["access-control-allow-origin"] = "*";
		set.headers["access-control-allow-methods"] = "GET, OPTIONS";
		set.headers["access-control-allow-headers"] = "*";
		return await fetchElimsUsers(
			query as Record<string, string | undefined>,
			await resolveRosterUser(request),
		);
	})
	.get("/v2/elims/users", async ({ query, set, request }) => {
		set.headers["access-control-allow-origin"] = "*";
		set.headers["access-control-allow-methods"] = "GET, OPTIONS";
		set.headers["access-control-allow-headers"] = "*";
		return await fetchElimsUsers(
			query as Record<string, string | undefined>,
			await resolveRosterUser(request),
		);
	})
	.get("/api/elims/users", async ({ query, set, request }) => {
		set.headers["access-control-allow-origin"] = "*";
		set.headers["access-control-allow-methods"] = "GET, OPTIONS";
		set.headers["access-control-allow-headers"] = "*";
		return await fetchElimsUsers(
			query as Record<string, string | undefined>,
			await resolveRosterUser(request),
		);
	});

// Bull Board queue administration at /admin/queues. Only mounted when
// QUEUE_ADMIN_ENABLED=true; the factory additionally requires an
// admin/owner session for every request and keeps the board read-only
// except for single failed-job retries (see routes/queue-admin.ts).
// Awaited at module load so `app` remains a fully built instance for
// `app.handle` callers; when disabled nothing is registered and there is
// no behaviour change.
if (isQueueAdminEnabled()) {
	app.use(await createQueueAdminRoutes());
}

// Registered before the static/SPA catch-all so /card.png on the stocks host
// resolves to the live stats image instead of index.html.
app.use(cardRoutes);
app.use(termsRoutes);
app.use(forumSigRoutes);
app.use(staticSpaPlugin).onError(({ code, error, set, request }) => {
	// Ensure CORS headers are set on all error responses, but only for origins
	// the CORS policy already trusts: reflecting an arbitrary Origin together
	// with `allow-credentials` would hand any site a credentialed error path.
	const origin = request.headers.get("origin");
	if (origin && isAllowedOrigin(origin)) {
		set.headers["access-control-allow-origin"] = origin;
		set.headers["access-control-allow-credentials"] = "true";
		set.headers["access-control-expose-headers"] =
			"Content-Disposition, Content-Type";
	}

	if (code === "NOT_FOUND") {
		set.status = 404;
		return {
			success: false,
			error: "Resource not found",
		};
	}

	if (code === "VALIDATION") {
		set.status = 400;
		return {
			success: false,
			error: "Validation failed",
			details: error.message,
		};
	}

	set.status = 500;
	return {
		success: false,
		error: "Internal Server Error",
	};
});

export { app };
export type App = typeof app;
