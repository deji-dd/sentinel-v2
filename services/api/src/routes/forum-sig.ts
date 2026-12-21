import { join } from "node:path";

import { Elysia } from "elysia";

/**
 * The high-resolution (1800×300) forum signature advert.
 *
 * The source lives in `web/shared-assets` so the Docker image ships it with
 * the other public static assets. Serving it here (rather than relying on the
 * SPA static middleware) gives it the extensionless `/forum-sig` alias and a
 * revalidating cache header, matching the shareable card and terms images.
 */
const SIGNATURE_PATH = join(
	import.meta.dir,
	"../../../../web/shared-assets/forum-sig.png",
);
const SIGNATURE_CACHE_CONTROL = "public, no-cache, max-age=0, must-revalidate";

async function serveForumSignature(request: Request): Promise<Response> {
	const file = Bun.file(SIGNATURE_PATH);
	if (!(await file.exists())) {
		return new Response("Forum signature is not available.", { status: 404 });
	}
	const body = new Uint8Array(await file.arrayBuffer());
	const etag = `"${Bun.hash(body).toString(16)}"`;
	const headers = {
		"cache-control": SIGNATURE_CACHE_CONTROL,
		etag,
		"content-type": "image/png",
	};
	if (request.headers.get("if-none-match") === etag) {
		return new Response(null, { status: 304, headers });
	}
	return new Response(body, { headers });
}

export const forumSigRoutes = new Elysia()
	.get("/forum-sig", ({ request }) => serveForumSignature(request))
	.get("/forum-sig.png", ({ request }) => serveForumSignature(request));
