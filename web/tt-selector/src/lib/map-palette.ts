/**
 * Torn's real territory colours, taken from the fills in Torn's live city-map
 * SVG. They are softer than the old planning palette and match what players
 * actually see on the official map (painted at 0.2 opacity).
 */
export const MAP_COLOR_PALETTE = [
	{ name: "Torn red", value: "#e74c3c" },
	{ name: "Torn orange", value: "#e48c1b" },
	{ name: "Torn blue", value: "#0492c2" },
	{ name: "Torn pink", value: "#f699cd" },
	{ name: "Torn green", value: "#34912d" },
	{ name: "Torn lime", value: "#99cc00" },
	{ name: "Torn cyan", value: "#33cccc" },
	{ name: "Torn charcoal", value: "#333333" },
	{ name: "Torn steel", value: "#808080" },
	{ name: "Torn grey", value: "#999999" },
] as const;

/**
 * Saved maps created before the Torn palette refresh store the old low-chroma
 * values, and the short-lived vivid palette. Upgrade those on load so existing
 * maps immediately pick up Torn's real colours without being overwritten.
 */
const LEGACY_PALETTE_UPGRADES: Record<string, string> = {
	// Original muted planning palette.
	"#7f9fc4": "#0492c2",
	"#c77f76": "#e74c3c",
	"#75b5a0": "#34912d",
	"#c9b17d": "#e48c1b",
	"#a68cc3": "#f699cd",
	"#c688a5": "#f699cd",
	"#6eb2c2": "#33cccc",
	"#c8977a": "#e48c1b",
	"#a6b67b": "#99cc00",
	"#8b98aa": "#0492c2",
	"#9a7da8": "#f699cd",
	"#b4aa9a": "#e48c1b",
	// Short-lived vivid palette.
	"#0049ff": "#0492c2",
	"#f472b6": "#f699cd",
	"#00b32a": "#34912d",
	"#ffff00": "#99cc00",
	"#00bfbf": "#33cccc",
	"#ff00d0": "#f699cd",
	"#8000c9": "#f699cd",
	"#88ff00": "#99cc00",
	"#bd7400": "#e48c1b",
	"#0084ff": "#0492c2",
	"#4f46e5": "#0492c2",
	"#e66429": "#e48c1b",
	"#ef4444": "#e74c3c",
};

export function upgradeLegacyPaletteColor(color: string): string {
	return LEGACY_PALETTE_UPGRADES[color.trim().toLowerCase()] ?? color;
}

export const DEFAULT_LABEL_COLORS = [
	MAP_COLOR_PALETTE[0].value,
	MAP_COLOR_PALETTE[1].value,
] as const;

const HEX_COLOR_PATTERN = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function expandHex(color: string): string | null {
	const match = HEX_COLOR_PATTERN.exec(color.trim());
	if (!match?.[1]) return null;
	const digits = match[1];
	return digits.length === 3
		? digits
				.split("")
				.map((digit) => digit + digit)
				.join("")
		: digits;
}

/** Returns the colour Torn uses for a territory layer. */
export function getMapColor(color: string): string {
	return upgradeLegacyPaletteColor(color);
}

function relativeLuminance(color: string): number | null {
	const hex = expandHex(color);
	if (!hex) return null;
	const channels = [0, 2, 4].map((offset) => {
		const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
		return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	});
	return (
		0.2126 * (channels[0] ?? 0) +
		0.7152 * (channels[1] ?? 0) +
		0.0722 * (channels[2] ?? 0)
	);
}

/** Picks the higher-contrast ink for text or an icon placed on a colour swatch. */
export function getSwatchTextColor(color: string): "#0b0e17" | "#ffffff" {
	const luminance = relativeLuminance(color);
	if (luminance === null) return "#ffffff";
	const darkContrast = (luminance + 0.05) / 0.056;
	const lightContrast = 1.05 / (luminance + 0.05);
	return darkContrast >= lightContrast ? "#0b0e17" : "#ffffff";
}

/** Picks an unused palette colour before cycling, keeping new layers distinct. */
export function pickNextPaletteColor(
	labels: ReadonlyArray<{ color: string }>,
): string {
	const used = new Set(labels.map((label) => label.color.toLowerCase()));
	return (
		MAP_COLOR_PALETTE.find((entry) => !used.has(entry.value.toLowerCase()))
			?.value ??
		MAP_COLOR_PALETTE[labels.length % MAP_COLOR_PALETTE.length]?.value ??
		MAP_COLOR_PALETTE[0].value
	);
}
