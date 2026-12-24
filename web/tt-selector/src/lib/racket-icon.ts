const RACKET_TYPE_SLUGS: Record<string, string> = {
	"arms dealer": "arms_dealer",
	bordello: "bordello",
	"bootleg distillery": "bootleg_distillery",
	"cannabis factory": "cannabis_factory",
	"drug lab": "drug_lab",
	"illegal casino": "illegal_casino",
	"money launderer": "money_launderer",
	"point broker": "point_broker",
	"protection racket": "protection_racket",
	"street surgeon": "street_surgeon",
	"truck stop": "truck_stop",
};

const RACKET_LEVEL_BY_ROMAN: Record<string, number> = {
	I: 1,
	II: 2,
	III: 3,
	IV: 4,
	V: 5,
};

/**
 * Resolves the racket-type icon Torn uses on its city map. The API stores both
 * the type and level in the display name ("Drug Lab V"), and most responses
 * also include the level directly. Unknown types safely fall back to the
 * selector's small gold marker.
 */
export function getRacketIconFile(
	racket: { name: string; level?: number | null } | null | undefined,
): string | null {
	if (!racket?.name) return null;

	const match = /^(.*?)\s+(I|II|III|IV|V)$/.exec(racket.name.trim());
	if (!match?.[1] || !match[2]) return null;

	const slug = RACKET_TYPE_SLUGS[match[1].trim().toLowerCase()];
	const parsedLevel = RACKET_LEVEL_BY_ROMAN[match[2]];
	const level =
		typeof racket.level === "number" ? racket.level : (parsedLevel ?? null);
	if (!slug || !level || level < 1 || level > 5) return null;

	return `${slug}_level_${level}.png`;
}
