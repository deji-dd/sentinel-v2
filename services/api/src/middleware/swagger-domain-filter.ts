import { Elysia } from "elysia";

export interface SwaggerDomainConfig {
	title: string;
	description: string;
	isPathAllowed: (path: string) => boolean;
}

const ELIMS_EXACT_PATHS = new Set([
	"/users",
	"/api/users",
	"/v2/elims/users",
	"/api/elims/users",
]);

export const DOMAIN_CONFIGS: Record<string, SwaggerDomainConfig> = {
	// Elims Tournament Dashboard
	"elims.blasted-labs.tech": {
		title: "Sentinel V2 — Elims API",
		description:
			"Tournament and elimination tracking endpoints for Sentinel Elims Dashboard.",
		isPathAllowed: (path: string) =>
			path.startsWith("/api/health") ||
			path.startsWith("/health") ||
			path.startsWith("/v2/elims") ||
			path.startsWith("/v2/auth") ||
			path.startsWith("/api/ws/elims-tournament") ||
			path.startsWith("/ws/elims-tournament") ||
			ELIMS_EXACT_PATHS.has(path),
	},

	// Territory War (TT) Selector
	"tt-selector.blasted-labs.tech": {
		title: "Sentinel V2 — TT Selector API",
		description: "Territory war & target selector endpoints.",
		isPathAllowed: (path: string) =>
			path.startsWith("/api/health") ||
			path.startsWith("/health") ||
			path.startsWith("/v2/tt") ||
			path.startsWith("/v2/auth"),
	},

	// Sentinel Capital
	"stocks.blasted-labs.tech": {
		title: "Sentinel V2 — Capital API",
		description:
			"Sentinel Capital public, investor and admin endpoints for the managed stock fund.",
		isPathAllowed: (path: string) =>
			path.startsWith("/health") ||
			path.startsWith("/api/health") ||
			path.startsWith("/v2/capital") ||
			path.startsWith("/api/ws/capital") ||
			path.startsWith("/v2/auth"),
	},

	// Bot Configuration Dashboard
	"dashboard.blasted-labs.tech": {
		title: "Sentinel V2 — Bot Configuration API",
		description:
			"Guild configuration, verification, reaction roles, and faction API for Sentinel Bot.",
		isPathAllowed: (path: string) =>
			path.startsWith("/health") ||
			path.startsWith("/api/health") ||
			path.startsWith("/v2/guilds") ||
			path.startsWith("/v2/system") ||
			path.startsWith("/v2/auth") ||
			path.startsWith("/v2/subversive") ||
			path.startsWith("/v2/merc"),
	},
	"sentinel.blasted-labs.tech": {
		title: "Sentinel V2 — Bot Configuration API",
		description:
			"Guild configuration, verification, reaction roles, and faction API for Sentinel Bot.",
		isPathAllowed: (path: string) =>
			path.startsWith("/health") ||
			path.startsWith("/api/health") ||
			path.startsWith("/v2/guilds") ||
			path.startsWith("/v2/system") ||
			path.startsWith("/v2/auth") ||
			path.startsWith("/v2/subversive") ||
			path.startsWith("/v2/merc"),
	},
	"yaba.blasted-labs.tech": {
		title: "Sentinel V2 — YABA Faction Report API",
		description:
			"Public leaderboards and admin controls for the YABA faction report.",
		isPathAllowed: (path: string) =>
			path.startsWith("/health") ||
			path.startsWith("/api/health") ||
			path.startsWith("/v2/yaba") ||
			path.startsWith("/v2/auth"),
	},
	"subversive.blasted-labs.tech": {
		title: "Sentinel V2 — Subversive Faction API",
		description: "Subversive faction operations, recruitment, and dibs API.",
		isPathAllowed: (path: string) =>
			path.startsWith("/health") ||
			path.startsWith("/api/health") ||
			path.startsWith("/v2/subversive") ||
			path.startsWith("/v2/target-finder") ||
			path.startsWith("/v2/auth") ||
			path.startsWith("/api/v1/target-finder"),
	},
};

export const DEFAULT_SWAGGER_CONFIG: SwaggerDomainConfig = {
	title: "Sentinel V2 API Documentation",
	description:
		"Scalable backend API serving Sentinel V2 UIs and automation services.",
	isPathAllowed: () => true,
};

export function resolveDomainConfig(request: Request): SwaggerDomainConfig {
	const hostHeader = request.headers.get("host") ?? "";
	const forwardedHost = request.headers.get("x-forwarded-host") ?? "";
	const originHeader = request.headers.get("origin") ?? "";

	let urlHostname = "";
	try {
		urlHostname = new URL(request.url).hostname.toLowerCase();
	} catch {
		// Ignore invalid URL
	}

	const host =
		hostHeader.split(":")[0]?.toLowerCase() ||
		forwardedHost.split(":")[0]?.toLowerCase() ||
		urlHostname;

	// Explicit check for api.blasted-labs.tech, swagger.ayodeji.name.ng or localhost/127.0.0.1 -> default full API
	if (
		host === "api.blasted-labs.tech" ||
		host === "swagger.ayodeji.name.ng" ||
		host === "localhost" ||
		host === "127.0.0.1" ||
		!host
	) {
		return DEFAULT_SWAGGER_CONFIG;
	}

	const directMatch = DOMAIN_CONFIGS[host];
	if (directMatch) {
		return directMatch;
	}

	// Try finding match from origin header if host header was generic (e.g. reverse proxy)
	if (originHeader) {
		try {
			const originUrl = new URL(originHeader);
			const originHost = originUrl.hostname.toLowerCase();
			const originMatch = DOMAIN_CONFIGS[originHost];
			if (originMatch) {
				return originMatch;
			}
		} catch {
			// Ignore invalid origin URL
		}
	}

	// Fallback to default full API
	return DEFAULT_SWAGGER_CONFIG;
}

/**
 * Elysia plugin that intercepts `/swagger` and `/swagger/json`
 * to dynamically filter the OpenAPI specification and customize titles per domain.
 */
export const swaggerDomainFilterPlugin = new Elysia({
	name: "middleware.swaggerDomainFilter",
}).mapResponse({ as: "global" }, async ({ request, path, response }) => {
	// Handle /swagger/json
	if (
		(path === "/swagger/json" || path === "/swagger/json/") &&
		typeof response === "object" &&
		response !== null
	) {
		const config = resolveDomainConfig(request);
		const spec = response as Record<string, unknown>;

		const rawPaths = (spec.paths as Record<string, unknown> | undefined) ?? {};
		const filteredPaths: Record<string, unknown> = {};
		const usedTags = new Set<string>();

		for (const [routePath, methods] of Object.entries(rawPaths)) {
			if (config.isPathAllowed(routePath)) {
				filteredPaths[routePath] = methods;
				if (typeof methods === "object" && methods !== null) {
					for (const methodConfig of Object.values(methods)) {
						if (
							typeof methodConfig === "object" &&
							methodConfig !== null &&
							"tags" in methodConfig &&
							Array.isArray((methodConfig as { tags: unknown }).tags)
						) {
							for (const tag of (methodConfig as { tags: unknown[] }).tags) {
								if (typeof tag === "string") {
									usedTags.add(tag);
								}
							}
						}
					}
				}
			}
		}

		const rawInfo = (spec.info as Record<string, unknown> | undefined) ?? {};
		const updatedInfo = {
			...rawInfo,
			title: config.title,
			description: config.description,
		};

		const rawTags = spec.tags;
		const filteredTags = Array.isArray(rawTags)
			? rawTags.filter((t) => {
					if (typeof t === "object" && t !== null && "name" in t) {
						const name = (t as { name: unknown }).name;
						return typeof name === "string" && usedTags.has(name);
					}
					return false;
				})
			: rawTags;

		const scopedSpec = {
			...spec,
			info: updatedInfo,
			paths: filteredPaths,
			tags: filteredTags,
		};

		return new Response(JSON.stringify(scopedSpec), {
			headers: {
				"content-type": "application/json; charset=utf-8",
			},
		});
	}

	// Handle /swagger HTML
	if (path === "/swagger" || path === "/swagger/") {
		const config = resolveDomainConfig(request);
		const rawRes =
			typeof response === "function"
				? (response as () => Response)()
				: response;

		if (rawRes instanceof Response) {
			const html = await rawRes.text();
			const updatedHtml = html
				.replace(/<title>.*?<\/title>/, `<title>${config.title}</title>`)
				.replace(
					/<meta\s+name="description"\s+content=".*?"\s*\/?>/i,
					`<meta name="description" content="${config.description}" />`,
				)
				.replace(
					/<meta\s+name="og:description"\s+content=".*?"\s*\/?>/i,
					`<meta name="og:description" content="${config.description}" />`,
				);

			return new Response(updatedHtml, {
				headers: {
					"content-type": "text/html; charset=utf8",
				},
			});
		}
	}
});
