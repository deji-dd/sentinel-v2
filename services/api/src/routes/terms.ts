import { Elysia } from "elysia";

import {
	CAPITAL_TERMS_CACHE_CONTROL,
	capitalTermsEtag,
	rasterizeTermsPng,
	renderPublicTermsSvgCached,
} from "../lib/capital-terms";

/**
 * Short aliases for the generated risks & terms image on the stocks host,
 * matching /card.png and /card.svg. The canonical API paths live under
 * /v2/capital/public/terms.*.
 */
async function serveTermsSvg(
	request: Request,
	set: { headers: Record<string, string | number>; status?: number | string },
): Promise<string> {
	const svg = await renderPublicTermsSvgCached();
	const etag = capitalTermsEtag(svg);
	set.headers["cache-control"] = CAPITAL_TERMS_CACHE_CONTROL;
	set.headers["etag"] = etag;
	if (request.headers.get("if-none-match") === etag) {
		set.status = 304;
		return "";
	}
	set.headers["content-type"] = "image/svg+xml; charset=utf-8";
	return svg;
}

export const termsRoutes = new Elysia()
	.get("/terms", ({ request, set }) => serveTermsSvg(request, set))
	.get("/terms.svg", ({ request, set }) => serveTermsSvg(request, set))
	.get("/terms.png", async ({ request }) => {
		const svg = await renderPublicTermsSvgCached();
		const etag = capitalTermsEtag(svg);
		const headers = {
			"cache-control": CAPITAL_TERMS_CACHE_CONTROL,
			etag,
		};
		if (request.headers.get("if-none-match") === etag) {
			return new Response(null, { status: 304, headers });
		}
		return new Response(rasterizeTermsPng(svg), {
			headers: {
				...headers,
				"content-type": "image/png",
			},
		});
	});
