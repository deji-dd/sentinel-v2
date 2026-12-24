import { existsSync } from "node:fs";
import { extname, join } from "node:path";

import { Elysia } from "elysia";

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
};

/**
 * Host-based & SPA fallback static file serving plugin for Elysia.
 * Serves bundled static assets from web frontends based on request Host/Origin.
 */
export const staticSpaPlugin = new Elysia({ name: "middleware.staticSpa" }).get(
	"*",
	async ({ request, set }) => {
		const url = new URL(request.url);
		const host = request.headers.get("host") ?? "";
		const origin = request.headers.get("origin") ?? "";

		if (
			host.startsWith("api.elims") &&
			(url.pathname === "/" || url.pathname === "")
		) {
			set.headers["content-type"] = "application/json; charset=utf-8";
			set.headers["access-control-allow-origin"] = "*";
			return {
				service: "api.elims.blasted-labs.tech",
				status: "online",
				endpoints: {
					users: "/users",
					usersApi: "/api/users",
					usersV2: "/v2/elims/users",
				},
			};
		}

		if (host.startsWith("sentinel.blasted-labs.tech")) {
			if (
				url.pathname.startsWith("/api") ||
				url.pathname.startsWith("/v2") ||
				url.pathname.startsWith("/v1")
			) {
				set.redirect = `https://api.blasted-labs.tech${url.pathname}${url.search}`;
				set.status = 308;
				return;
			}
			set.redirect = `https://dashboard.blasted-labs.tech${url.pathname}${url.search}`;
			set.status = 308;
			return;
		}

		if (host.startsWith("subversive.blasted-labs.tech")) {
			if (
				url.pathname.startsWith("/api") ||
				url.pathname.startsWith("/v2") ||
				url.pathname.startsWith("/v1")
			) {
				set.redirect = `https://api.blasted-labs.tech${url.pathname}${url.search}`;
				set.status = 308;
				return;
			}
		}

		// Bypass API, Swagger, and system routes, or api subdomains with 404
		if (
			url.pathname.startsWith("/api") ||
			url.pathname.startsWith("/v2") ||
			url.pathname.startsWith("/v1") ||
			url.pathname.startsWith("/swagger") ||
			host.startsWith("api.")
		) {
			set.status = 404;
			return {
				success: false,
				error: "Resource not found",
			};
		}

		let appDir = "web/dashboard/dist";

		if (
			host.includes("tt-selector") ||
			host.startsWith("tt.") ||
			origin.includes("tt-selector")
		) {
			appDir = "web/tt-selector/dist";
		} else if (
			host.includes("elims.") ||
			host.includes("elims-dashboard") ||
			origin.includes("elims")
		) {
			appDir = "web/dashboard/dist";
		} else if (host.includes("stocks.") || origin.includes("stocks.")) {
			appDir = "web/stocks/dist";
		} else if (
			host.includes("subversive.") ||
			host.includes("subversive-dashboard") ||
			origin.includes("subversive")
		) {
			appDir = "web/dashboard/dist";
		}

		const rootDir = join(import.meta.dir, "../../../..", appDir);
		const sharedDir = join(import.meta.dir, "../../../../web/shared-assets");
		const relativePath = url.pathname.slice(1);
		const filePath = join(rootDir, relativePath);
		const sharedFilePath = join(sharedDir, relativePath);

		// Serve static asset file if it exists in app dist or in web/shared-assets
		const targetFile =
			relativePath &&
			existsSync(filePath) &&
			(await Bun.file(filePath).exists())
				? filePath
				: relativePath &&
					  existsSync(sharedFilePath) &&
					  (await Bun.file(sharedFilePath).exists())
					? sharedFilePath
					: null;

		if (targetFile) {
			const file = Bun.file(targetFile);
			const ext = extname(targetFile).toLowerCase();
			const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
			// Only Vite's content-hashed assets are safe to cache forever. Root
			// files like favicon.ico and apple-touch-icon.png keep stable names
			// across releases; immutable caching (and Cloudflare's edge cache)
			// made the old Sentinel icon stick for a year after the rebrand.
			const hashedAsset = relativePath.startsWith("assets/");
			const cacheControl =
				ext === ".html"
					? "no-cache"
					: hashedAsset
						? "public, max-age=31536000, immutable"
						: "public, max-age=0, must-revalidate";

			return new Response(file, {
				headers: {
					"Content-Type": contentType,
					"Cache-Control": cacheControl,
				},
			});
		}

		// A missing asset must be a real 404, not a 200 HTML document.
		// Serving index.html for file-like paths lets browsers/CDNs cache HTML
		// under an asset URL, which can mask a deploy and poison later loads.
		if (relativePath && !relativePath.endsWith("/") && extname(relativePath)) {
			set.status = 404;
			return {
				success: false,
				error: "Resource not found",
			};
		}

		// Fallback to index.html for HTML5 SPA client routing
		const indexPath = join(rootDir, "index.html");
		if (existsSync(indexPath)) {
			const indexFile = Bun.file(indexPath);
			return new Response(indexFile, {
				headers: {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-cache",
				},
			});
		}

		set.status = 404;
		return {
			success: false,
			error: "Static SPA build files not found. Run bun dashboard:build first.",
		};
	},
);
