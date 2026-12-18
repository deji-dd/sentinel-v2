/**
 * Shareable stats card for Blasted Stocks.
 *
 * Renders the public fund figures as a self-contained SVG so the API can serve
 * it at a stable URL and forums/Discord can embed the PNG. The renderer itself
 * is a pure display string: no money arithmetic. Cash figures never reach it:
 * `renderPublicCardSvg` zeroes every private money field before rendering, and
 * the card only prints rates, percentages and ratios.
 */
import { Resvg } from "@resvg/resvg-js";
import {
	CAPITAL_CALMAR_MIN_DRAWDOWN_PCT,
	CAPITAL_SHORT_TRACK_DAYS,
	type CapitalPerformancePoint,
	type CapitalSummary,
} from "@sentinel/schemas";

import {
	getCapitalPublicPerformance,
	getCapitalSummary,
} from "./capital-service";

export type CapitalCardTheme = "dark" | "light";

export interface CapitalStatsCardInput {
	summary: CapitalSummary;
	/** Unit-price history for the sparkline; fewer than two points draws none. */
	performance?: CapitalPerformancePoint[];
	theme?: CapitalCardTheme;
}

interface CardPalette {
	background: string;
	panel: string;
	border: string;
	text: string;
	muted: string;
	accent: string;
	/** Web UI primary token (oklch(0.62 0.19 259) / oklch(0.55 0.2 259)). */
	primary: string;
	positive: string;
	negative: string;
}

const THEMES: Record<CapitalCardTheme, CardPalette> = {
	dark: {
		background: "#0b1220",
		panel: "#111a2e",
		border: "#1f2a44",
		text: "#e5e7eb",
		muted: "#94a3b8",
		accent: "#38bdf8",
		primary: "#3581f6",
		positive: "#34d399",
		negative: "#f87171",
	},
	light: {
		background: "#f8fafc",
		panel: "#ffffff",
		border: "#e2e8f0",
		text: "#0f172a",
		muted: "#64748b",
		accent: "#0284c7",
		primary: "#146ae3",
		positive: "#059669",
		negative: "#dc2626",
	},
};

const CARD_WIDTH = 1000;
const CARD_HEIGHT = 520;
const PAD = 48;
const COLUMNS = 3;
const COLUMN_WIDTH = (CARD_WIDTH - PAD * 2) / COLUMNS;

const XML_ESCAPES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&apos;",
};

/** Escapes text for SVG/XML; stock and book names are user-editable. */
export function escapeXml(value: string): string {
	return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);
}

function signedPct(value: number | null, digits = 2): string {
	if (value === null || !Number.isFinite(value)) return "—";
	return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function ratio(value: number | null, digits = 2): string {
	if (value === null || !Number.isFinite(value)) return "—";
	return value.toFixed(digits);
}

function magnitudePct(value: number | null, digits = 2): string {
	if (value === null || !Number.isFinite(value)) return "—";
	return `${value.toFixed(digits)}%`;
}

function usd(value: string, digits = 6): string {
	const amount = Number(value);
	if (!Number.isFinite(amount)) return "—";
	return `$${amount.toLocaleString("en-US", {
		minimumFractionDigits: digits,
		maximumFractionDigits: digits,
	})}`;
}

/**
 * Matches the web header wordmark: plain display name with the final word
 * (“Stocks”) in the primary theme colour.
 */
function wordmarkMarkup(displayName: string, palette: CardPalette): string {
	const upper = displayName.toUpperCase();
	const lastSpace = upper.lastIndexOf(" ");
	if (lastSpace === -1) return escapeXml(upper);
	const lead = upper.slice(0, lastSpace + 1);
	const tail = upper.slice(lastSpace + 1);
	return `${escapeXml(lead)}<tspan fill="${palette.primary}">${escapeXml(tail)}</tspan>`;
}

function asOf(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return "now";
	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Short UTC date for the sparkline range labels ("Nov 11"). */
function shortDate(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return "";
	return date.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});
}

/**
 * Compact unit-price sparkline for the hero strip.
 *
 * Pure geometry over the public performance points: the series is stretched
 * to the box (a shareable card cares about shape, not axis fidelity), with a
 * soft area fill and an endpoint dot so the latest mark reads at card scale.
 * No trend/MA/drawdown overlays: at 80px tall they are noise, not signal.
 */
function sparklineMarkup(
	points: CapitalPerformancePoint[],
	box: { x: number; y: number; width: number; height: number },
	palette: CardPalette,
): string {
	const values = points
		.map((point) => Number(point.navPerUnit))
		.filter((value) => Number.isFinite(value));
	if (values.length < 2) return "";
	const min = Math.min(...values);
	const max = Math.max(...values);
	const span = max - min || Math.abs(max) * 0.001 || 1;
	const stepX = box.width / (values.length - 1);
	const yFor = (value: number) =>
		box.y + box.height - ((value - min) / span) * box.height;
	const line = values
		.map(
			(value, index) =>
				`${index === 0 ? "M" : "L"}${(box.x + index * stepX).toFixed(1)} ${yFor(value).toFixed(1)}`,
		)
		.join(" ");
	const area = `${line} L${(box.x + box.width).toFixed(1)} ${box.y + box.height} L${box.x} ${box.y + box.height} Z`;
	const last = values[values.length - 1] ?? min;
	return `
	<path d="${area}" fill="${palette.accent}" fill-opacity="0.10"/>
	<path d="${line}" fill="none" stroke="${palette.accent}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
	<circle cx="${(box.x + box.width).toFixed(1)}" cy="${yFor(last).toFixed(1)}" r="4" fill="${palette.accent}"/>`;
}

/** Renders the public fund summary as a standalone SVG document. */
export function renderCapitalStatsCard(input: CapitalStatsCardInput): string {
	const { summary, performance = [], theme = "dark" } = input;
	const palette = THEMES[theme];
	const days = summary.daysRunning;
	const shortTrack = days !== null && days < CAPITAL_SHORT_TRACK_DAYS;

	const cells: Array<{ label: string; value: string; tone?: string }> = [
		{
			label: "SINCE INCEPTION",
			value: signedPct(summary.totalReturnPct),
			tone:
				summary.totalReturnPct === null
					? palette.text
					: summary.totalReturnPct >= 0
						? palette.positive
						: palette.negative,
		},
		{
			label: shortTrack ? "CAGR · SHORT TRACK" : "CAGR",
			value: signedPct(summary.cagrSinceInceptionPct),
			tone:
				summary.cagrSinceInceptionPct === null
					? palette.text
					: summary.cagrSinceInceptionPct >= 0
						? palette.positive
						: palette.negative,
		},
		{
			label: "MAX DRAWDOWN",
			value: magnitudePct(summary.maxDrawdownPct),
		},
		{ label: "SHARPE", value: ratio(summary.sharpeSinceInception) },
		{
			// Same rule as the web KPI cards: below this drawdown Calmar is a
			// division artefact (348 from a 0.07% dip), so it prints a dash.
			label: "CALMAR",
			value:
				(summary.maxDrawdownPct ?? 0) < CAPITAL_CALMAR_MIN_DRAWDOWN_PCT
					? "—"
					: ratio(summary.calmarSinceInception),
		},
		{ label: "INVESTORS", value: String(summary.investorCount) },
	];

	const cellMarkup = cells
		.map((cell, index) => {
			const column = index % COLUMNS;
			const row = Math.floor(index / COLUMNS);
			const x = PAD + column * COLUMN_WIDTH;
			const labelY = 348 + row * 72;
			const valueY = labelY + 28;
			return `
		<text x="${x}" y="${labelY}" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.6">${escapeXml(cell.label)}</text>
		<text x="${x}" y="${valueY}" fill="${cell.tone ?? palette.text}" font-size="24" font-weight="700">${escapeXml(cell.value)}</text>`;
		})
		.join("");

	const spark = sparklineMarkup(
		performance,
		{ x: PAD, y: 216, width: CARD_WIDTH - PAD * 2, height: 80 },
		palette,
	);
	const firstLabel = shortDate(performance[0]?.capturedAtIso ?? "");
	const lastLabel = shortDate(
		performance[performance.length - 1]?.capturedAtIso ?? "",
	);
	const rangeMarkup = spark
		? `
	<text x="${PAD}" y="312" fill="${palette.muted}" font-size="10">${escapeXml(firstLabel)}</text>
	<text x="${CARD_WIDTH - PAD}" y="312" fill="${palette.muted}" font-size="10" text-anchor="end">${escapeXml(lastLabel)} · daily</text>`
		: "";

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" font-family="DejaVu Sans, Verdana, Arial, sans-serif" role="img" aria-label="Blasted Stocks fund statistics">
	<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="24" fill="${palette.background}"/>
	<rect x="1" y="1" width="${CARD_WIDTH - 2}" height="${CARD_HEIGHT - 2}" rx="23" fill="none" stroke="${palette.border}"/>
	<rect x="${PAD}" y="${PAD}" width="8" height="44" rx="4" fill="${palette.accent}"/>
	<text x="${PAD + 22}" y="62" fill="${palette.text}" font-size="24" font-weight="800" letter-spacing="2.5">${wordmarkMarkup(summary.displayName, palette)}</text>
	<text x="${PAD + 22}" y="86" fill="${palette.muted}" font-size="12">Managed Torn City stock fund</text>
	<text x="${CARD_WIDTH - PAD}" y="86" fill="${palette.muted}" font-size="12" text-anchor="end">as of ${escapeXml(asOf(summary.asOfIso))}</text>

	<line x1="${PAD}" y1="116" x2="${CARD_WIDTH - PAD}" y2="116" stroke="${palette.border}"/>

	<text x="${PAD}" y="152" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.6">UNIT PRICE</text>
	<text x="${PAD}" y="200" fill="${palette.text}" font-size="48" font-weight="800">${escapeXml(usd(summary.navPerUnit))}</text>
	<text x="${CARD_WIDTH - PAD}" y="152" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.6" text-anchor="end">${days === null ? "NO TRACK RECORD YET" : `${days} DAYS RUNNING`}</text>
	<text x="${CARD_WIDTH - PAD}" y="176" fill="${palette.muted}" font-size="12" text-anchor="end">${shortTrack ? "Short track record: annualized figures are unreliable" : "Indicative · past performance is not a promise"}</text>
${spark}${rangeMarkup}

${cellMarkup}

	<line x1="${PAD}" y1="472" x2="${CARD_WIDTH - PAD}" y2="472" stroke="${palette.border}"/>
	<text x="${PAD}" y="500" fill="${palette.muted}" font-size="11">Unit price starts at $1.00. Deposits and withdrawals buy or redeem units at that price, so they do not move it.</text>
</svg>`;
}

/**
 * The card for the live public book, following the same fixed disclosure
 * policy as the public page: rates and percentages only, never cash figures.
 * The summary is zeroed defensively so a future cell cannot leak a money
 * figure by accident, and the sparkline gets the same daily series the public
 * page chart uses.
 */
export async function renderPublicCardSvg(
	theme: CapitalCardTheme = "dark",
): Promise<string> {
	const { summary } = await getCapitalSummary("live");
	const performance = await getCapitalPublicPerformance("live", "daily");
	return renderCapitalStatsCard({
		summary: {
			...summary,
			aum: "0",
			positionsValue: "0",
			cash: "0",
			cumulativePayouts: "0",
			unitsOutstanding: "0",
			cumulativeFees: "0",
			investedCapital: "0",
		},
		performance,
		theme,
	});
}

/**
 * Rasterizes the card SVG at 2× for forums and Discord, which do not render
 * SVG inline. A 1× raster looks soft on retina displays and when scaled down.
 */
export function rasterizeCardPng(svg: string): Uint8Array<ArrayBuffer> {
	const png = new Resvg(svg, {
		fitTo: { mode: "width", value: 2000 },
		font: { defaultFontFamily: "DejaVu Sans" },
	})
		.render()
		.asPng();
	// Copy into an ArrayBuffer-backed view: Buffer's ArrayBufferLike backing is
	// not assignable to the DOM BodyInit type.
	return new Uint8Array(png);
}

/** PNG version for forums and Discord, which do not render SVG inline. */
export async function renderPublicCardPng(
	theme: CapitalCardTheme = "dark",
): Promise<Uint8Array<ArrayBuffer>> {
	return rasterizeCardPng(await renderPublicCardSvg(theme));
}

/**
 * Card responses always revalidate: an embed must never show a stale unit
 * price. The ETag is a hash of the rendered SVG, and the as-of line is
 * minute-precision, so revalidation is a cheap 304 within a minute.
 */
export const CAPITAL_CARD_CACHE_CONTROL =
	"public, no-cache, max-age=0, must-revalidate";

/** Strong ETag for a rendered card. */
export function capitalCardEtag(svg: string): string {
	return `"${Bun.hash(svg).toString(16)}"`;
}

const CARD_MEMO_MS = 30_000;
const cardMemo = new Map<CapitalCardTheme, { at: number; svg: string }>();

/**
 * Short in-process memo for the unauthenticated card endpoints.
 *
 * They revalidate on every load, so without this a forum or Discord burst
 * pays the queries and the SVG render per request. Thirty seconds is
 * invisible: the card's as-of line is minute-precision.
 */
export async function renderPublicCardSvgCached(
	theme: CapitalCardTheme = "dark",
): Promise<string> {
	const cached = cardMemo.get(theme);
	if (cached && Date.now() - cached.at < CARD_MEMO_MS) return cached.svg;
	const svg = await renderPublicCardSvg(theme);
	cardMemo.set(theme, { at: Date.now(), svg });
	return svg;
}
