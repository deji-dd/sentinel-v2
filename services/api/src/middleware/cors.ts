import cors from "@elysiajs/cors";
import { Elysia } from "elysia";

import { env } from "../config/env";

/**
 * Exact browser origins the API answers with credentials.
 *
 * Audit M3: the previous policy trusted EVERY `*.blasted-labs.tech` and
 * `*.ayodeji.name.ng` subdomain with `credentials: true`, alongside a
 * parent-domain session cookie. A compromised (or user-controlled) sibling
 * subdomain therefore made credentialed requests with the victim's session.
 *
 * There is deliberately no suffix matching here anymore. Production only
 * accepts the exact origins listed in ALLOWED_ORIGINS (config/env.ts). Local
 * development additionally allows loopback origins on any port so a local
 * Vite/web dev server keeps working without opening the production policy.
 */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isLoopbackDevOrigin(url: URL): boolean {
	if (url.protocol !== "http:" && url.protocol !== "https:") return false;
	return LOOPBACK_HOSTNAMES.has(url.hostname);
}

export function isAllowedOrigin(origin: string): boolean {
	if (typeof origin !== "string" || origin.length === 0) return false;

	// Exact-match allowlist applies in every environment.
	if (env.ALLOWED_ORIGINS.includes(origin)) return true;

	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return false;
	}

	// Normalise: an Origin header must be a bare origin (no path, credentials,
	// or trailing slash). Reject anything else instead of comparing prefixes.
	if (url.origin !== origin) return false;

	// Loopback dev servers (any port) are trusted outside production only.
	if (env.NODE_ENV !== "production" && isLoopbackDevOrigin(url)) return true;

	return false;
}

/**
 * CSRF defense for cookie-authenticated mutations (audit M3).
 *
 * A browser request that carries the session cookie must also carry an Origin
 * that is either this API's own origin or an explicitly allowed dashboard
 * origin. Cross-site form/fetch CSRF sends the attacker's Origin and is
 * rejected. Requests without a session cookie are unaffected — they cannot
 * ride a victim's cookie anyway and use bearer/internal credentials instead.
 */
export function isTrustedMutationOrigin(
	origin: string | null | undefined,
	requestUrl: string,
): boolean {
	if (!origin || origin === "null") return false;

	try {
		const requestOrigin = new URL(requestUrl).origin;
		if (origin === requestOrigin) return true;
	} catch {
		return false;
	}

	return isAllowedOrigin(origin);
}

/**
 * Scalable CORS plugin supporting the exact allowlist above.
 */
export const corsPlugin = new Elysia({ name: "middleware.cors" }).use(
	cors({
		origin: (request: Request): boolean => {
			const origin = request.headers.get("origin");
			if (!origin) return true; // Allow non-browser / server-to-server calls
			return isAllowedOrigin(origin);
		},
		credentials: true,
		allowedHeaders: [
			"Content-Type",
			"Authorization",
			"X-Client-App",
			"X-Requested-With",
			"X-Api-Key",
			"X-Internal-Bot-Token",
			"X-Merc-Control-Token",
		],
		exposeHeaders: ["Content-Disposition", "Content-Type"],
		maxAge: 86400,
		methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
	}),
);
