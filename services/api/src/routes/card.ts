import { Elysia, t } from "elysia";

import {
	CAPITAL_CARD_CACHE_CONTROL,
	capitalCardEtag,
	rasterizeCardPng,
	renderPublicCardSvgCached,
} from "../lib/capital-card";

/**
 * Short aliases for the stats card on the stocks host.
 *
 * `/card.png` is far easier to hand to a client or paste into a forum than the
 * canonical `/v2/capital/public/card.png`, and both are served by this same
 * app behind `stocks.blasted-labs.tech`. The canonical paths remain for API
 * consumers.
 *
 * The card must never be stale, so responses revalidate (`no-cache`) with an
 * ETag instead of trusting a browser copy; the render itself is memoized for
 * a few seconds in `capital-card.ts`.
 */
const query = t.Object({ theme: t.Optional(t.String()) });

type CardTheme = "dark" | "light";

function themeOf(value: string | undefined): CardTheme {
	return value === "light" ? "light" : "dark";
}

export const cardRoutes = new Elysia()
	.get(
		"/card.svg",
		async ({ query, request, set }) => {
			const svg = await renderPublicCardSvgCached(themeOf(query.theme));
			const etag = capitalCardEtag(svg);
			set.headers["cache-control"] = CAPITAL_CARD_CACHE_CONTROL;
			set.headers["etag"] = etag;
			if (request.headers.get("if-none-match") === etag) {
				set.status = 304;
				return "";
			}
			set.headers["content-type"] = "image/svg+xml; charset=utf-8";
			return svg;
		},
		{ query },
	)
	.get(
		"/card.png",
		async ({ query, request }) => {
			const svg = await renderPublicCardSvgCached(themeOf(query.theme));
			const etag = capitalCardEtag(svg);
			const headers = {
				"cache-control": CAPITAL_CARD_CACHE_CONTROL,
				etag,
			};
			if (request.headers.get("if-none-match") === etag) {
				return new Response(null, { status: 304, headers });
			}
			return new Response(rasterizeCardPng(svg), {
				headers: {
					...headers,
					"content-type": "image/png",
				},
			});
		},
		{ query },
	);
