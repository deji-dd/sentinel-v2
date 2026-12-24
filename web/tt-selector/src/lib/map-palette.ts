/**
 * Torn's own faction colour palette, read from the live map controller
 * (torn.get("colours") — IDs 1–13). The raw colours are intentionally vivid:
 * Torn paints them at 0.2 fill opacity over its grayscale city tiles, which is
 * what produces the soft, solid-looking colour blocks on city.php.
 *
 * The optional "muted" planning mode still desaturates these values, but the
 * default rendering mirrors Torn's colours and opacity.
 */
export const MAP_COLOR_PALETTE = [
	{ name: "Cobalt", value: "#0049ff" },
	{ name: "Peony", value: "#f472b6" },
	{ name: "Emerald", value: "#00b32a" },
	{ name: "Citron", value: "#ffff00" },
	{ name: "Turquoise", value: "#00bfbf" },
	{ name: "Fuchsia", value: "#ff00d0" },
	{ name: "Amethyst", value: "#8000c9" },
	{ name: "Chartreuse", value: "#88ff00" },
	{ name: "Amber", value: "#bd7400" },
	{ name: "Azure", value: "#0084ff" },
	{ name: "Indigo", value: "#4f46e5" },
	{ name: "Tangerine", value: "#e66429" },
	{ name: "Vermilion", value: "#ef4444" },
] as const;

/**
 * Saved maps created before the Torn palette refresh store the old low-chroma
 * values. Upgrade those on load using the nearest equivalent Torn hue so
 * existing maps immediately pick up the new look without being overwritten.
 */
const LEGACY_PALETTE_UPGRADES: Record<string, string> = {
	"#7f9fc4": "#0084ff",
	"#c77f76": "#ef4444",
	"#75b5a0": "#00b32a",
	"#c9b17d": "#ffff00",
	"#a68cc3": "#4f46e5",
	"#c688a5": "#f472b6",
	"#6eb2c2": "#00bfbf",
	"#c8977a": "#e66429",
	"#a6b67b": "#88ff00",
	"#8b98aa": "#0049ff",
	"#9a7da8": "#8000c9",
	"#b4aa9a": "#bd7400",
};

export function upgradeLegacyPaletteColor(color: string): string {
	return LEGACY_PALETTE_UPGRADES[color.trim().toLowerCase()] ?? color;
}

export const DEFAULT_LABEL_COLORS = [
	MAP_COLOR_PALETTE[0].value,
	MAP_COLOR_PALETTE[1].value,
] as const;

const MUTED_MAX_SATURATION = 0.42;
const MUTED_MIN_LIGHTNESS = 0.38;
const MUTED_MAX_LIGHTNESS = 0.68;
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

function rgbToHsl(red: number, green: number, blue: number) {
	const r = red / 255;
	const g = green / 255;
	const b = blue / 255;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const lightness = (max + min) / 2;
	const delta = max - min;

	if (delta === 0) return { hue: 0, saturation: 0, lightness };

	const saturation =
		lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
	let hue: number;
	if (max === r) {
		hue = (g - b) / delta + (g < b ? 6 : 0);
	} else if (max === g) {
		hue = (b - r) / delta + 2;
	} else {
		hue = (r - g) / delta + 4;
	}
	return { hue: hue * 60, saturation, lightness };
}

function hslToRgb(hue: number, saturation: number, lightness: number) {
	const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
	const h = hue / 60;
	const x = chroma * (1 - Math.abs((h % 2) - 1));
	const m = lightness - chroma / 2;
	let r = 0;
	let g = 0;
	let b = 0;

	if (h < 1) {
		r = chroma;
		g = x;
	} else if (h < 2) {
		r = x;
		g = chroma;
	} else if (h < 3) {
		g = chroma;
		b = x;
	} else if (h < 4) {
		g = x;
		b = chroma;
	} else if (h < 5) {
		r = x;
		b = chroma;
	} else {
		r = chroma;
		b = x;
	}

	return [r + m, g + m, b + m].map((channel) =>
		Math.round(Math.min(1, Math.max(0, channel)) * 255),
	) as [number, number, number];
}

function toHexChannel(channel: number): string {
	return channel.toString(16).padStart(2, "0");
}

/**
 * Pulls loud legacy/custom colours down to a calm, map-friendly range.
 * Colours that are already muted are left practically untouched, making this
 * safe to apply every time a map is painted without changing stored colours.
 */
export function muteMapColor(color: string): string {
	const hex = expandHex(color);
	if (!hex) return color;

	const red = Number.parseInt(hex.slice(0, 2), 16);
	const green = Number.parseInt(hex.slice(2, 4), 16);
	const blue = Number.parseInt(hex.slice(4, 6), 16);
	const hsl = rgbToHsl(red, green, blue);
	const saturation = Math.min(hsl.saturation, MUTED_MAX_SATURATION);
	const lightness = Math.min(
		MUTED_MAX_LIGHTNESS,
		Math.max(MUTED_MIN_LIGHTNESS, hsl.lightness),
	);
	const [r, g, b] = hslToRgb(hsl.hue, saturation, lightness);
	return `#${toHexChannel(r)}${toHexChannel(g)}${toHexChannel(b)}`;
}

/** Returns the colour that should be painted for a layer on the map. */
export function getMapColor(color: string, mutedColors = true): string {
	const sourceColor = upgradeLegacyPaletteColor(color);
	return mutedColors ? muteMapColor(sourceColor) : sourceColor;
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
