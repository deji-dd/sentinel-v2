import { Elysia, t } from "elysia";

import { renderPublicCardPng, renderPublicCardSvg } from "../lib/capital-card";

/**
 * Short aliases for the stats card on the stocks host.
 *
 * `/card.png` is far easier to hand to a client or paste into a forum than the
 * canonical `/v2/capital/public/card.png`, and both are served by this same
 * app behind `stocks.blasted-labs.tech`. The canonical paths remain for API
 * consumers.
 */
const CARD_CACHE = "public, max-age=60, stale-while-revalidate=300";

const query = t.Object({ theme: t.Optional(t.String()) });

export const cardRoutes = new Elysia()
	.get(
		"/card.svg",
		async ({ query, set }) => {
			const svg = await renderPublicCardSvg(
				query.theme === "light" ? "light" : "dark",
			);
			set.headers["content-type"] = "image/svg+xml; charset=utf-8";
			set.headers["cache-control"] = CARD_CACHE;
			return svg;
		},
		{ query },
	)
	.get(
		"/card.png",
		async ({ query }) => {
			const png = await renderPublicCardPng(
				query.theme === "light" ? "light" : "dark",
			);
			return new Response(png, {
				headers: {
					"content-type": "image/png",
					"cache-control": CARD_CACHE,
				},
			});
		},
		{ query },
	);
