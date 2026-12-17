import cors from "@elysiajs/cors";
import { Elysia } from "elysia";

import { env } from "../config/env";

/**
 * Browser origins the API answers with credentials.
 *
 * Development allows anything. In production the explicit allowlist is
 * extended to the blasted-labs.tech / ayodeji.name.ng family because the
 * session cookie is shared across those subdomains.
 */
export function isAllowedOrigin(origin: string): boolean {
	if (env.NODE_ENV === "development") return true;
	if (env.ALLOWED_ORIGINS.includes(origin)) return true;

	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return false;
	}

	return (
		url.hostname === "blasted-labs.tech" ||
		url.hostname.endsWith(".blasted-labs.tech") ||
		url.hostname === "ayodeji.name.ng" ||
		url.hostname.endsWith(".ayodeji.name.ng")
	);
}

/**
 * Scalable CORS plugin supporting multiple UI domains / origins.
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
		],
		exposeHeaders: ["Content-Disposition", "Content-Type"],
		maxAge: 86400,
		methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
	}),
);
