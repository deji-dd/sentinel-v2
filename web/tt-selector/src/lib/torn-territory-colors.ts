const territoryMapUrl = new URL(
	"../../assets/torn-territory-map.svg",
	import.meta.url,
).href;

export type TornTerritoryColors = Record<string, string>;

/**
 * Extracts the per-territory fill colour from Torn's city-map SVG. That fill
 * is the faction's real Torn colour, so imported factions can keep matching
 * the official map instead of getting an arbitrary palette colour.
 */
export function parseTornTerritoryColors(svg: string): TornTerritoryColors {
	const colors: TornTerritoryColors = {};
	const pathPattern = /<path\b[^>]*>/g;

	for (const match of svg.matchAll(pathPattern)) {
		const tag = match[0];
		const classMatch = /\bclass="([^"]*)"/.exec(tag);
		if (!classMatch || !/\bterritory\b/.test(classMatch[1] ?? "")) continue;
		const labelMatch = /\baria-label="([^"]+)"/.exec(tag);
		const fillMatch = /\bfill="([^"]+)"/.exec(tag);
		if (!labelMatch?.[1] || !fillMatch?.[1]) continue;
		const fill = fillMatch[1].trim().toLowerCase();
		if (!/^#[0-9a-f]{6}$/.test(fill)) continue;
		colors[labelMatch[1]] = fill;
	}

	return colors;
}

let colorCache: Promise<TornTerritoryColors> | null = null;

/** Lazily reads (and caches) the colour lookup from the bundled map SVG. */
export function loadTornTerritoryColors(): Promise<TornTerritoryColors> {
	if (!colorCache) {
		colorCache = fetch(territoryMapUrl)
			.then((res) => {
				if (!res.ok)
					throw new Error(`Failed to load territory SVG: ${res.status}`);
				return res.text();
			})
			.then(parseTornTerritoryColors)
			.catch((error: unknown) => {
				colorCache = null;
				throw error;
			});
	}
	return colorCache;
}
