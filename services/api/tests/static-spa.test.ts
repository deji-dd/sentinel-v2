import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { Elysia } from "elysia";

import { staticSpaPlugin } from "../src/middleware/static-spa";

const app = new Elysia().use(staticSpaPlugin);
const assetsDir = join(import.meta.dir, "../../../web/tt-selector/dist/assets");
const hasBuild = existsSync(assetsDir);
const assetNames = hasBuild ? readdirSync(assetsDir) : [];

function ttSelectorRequest(path: string): Request {
	return new Request(`https://tt-selector.blasted-labs.tech${path}`, {
		headers: { host: "tt-selector.blasted-labs.tech" },
	});
}

describe("tt-selector static assets", () => {
	it.skipIf(!hasBuild)(
		"serves the content-hashed city texture as WebP with immutable caching",
		async () => {
			const cityTexture = assetNames.find((name) =>
				/^torn-citymap-.*\.webp$/.test(name),
			);
			expect(cityTexture).toBeDefined();

			const response = await app.handle(
				ttSelectorRequest(`/assets/${cityTexture}`),
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("image/webp");
			expect(response.headers.get("cache-control")).toBe(
				"public, max-age=31536000, immutable",
			);
		},
	);

	it("returns a real 404 for missing asset URLs instead of cached HTML", async () => {
		const response = await app.handle(
			ttSelectorRequest("/assets/missing-asset.webp"),
		);
		expect(response.status).toBe(404);
		expect(response.headers.get("content-type") ?? "").not.toContain(
			"text/html",
		);
	});

	it("keeps the SPA fallback for extensionless client routes", async () => {
		const response = await app.handle(ttSelectorRequest("/dashboard/example"));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/html");
		expect(response.headers.get("cache-control")).toBe("no-cache");
	});
});
