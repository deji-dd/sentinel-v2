/**
 * Shareable stats card for Blasted Stocks.
 *
 * Renders the public fund figures as a self-contained SVG so the API can serve
 * it at a stable URL and forums/Discord can embed the PNG. The renderer itself
 * is a pure display string: no book-money arithmetic. Cash figures never reach
 * it: `renderPublicCardSvg` zeroes every private money field before rendering,
 * and the card only prints rates, percentages, ratios and a fixed illustrative
 * $1B projection principal that is not read from the book.
 */
import { Resvg } from "@resvg/resvg-js";
import {
	CAPITAL_CALMAR_MIN_DRAWDOWN_PCT,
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
	/** Web UI primary token (emerald on paper). */
	primary: string;
	/** The wordmark's gold full stop. */
	gold: string;
	positive: string;
	negative: string;
}

const THEMES: Record<CapitalCardTheme, CardPalette> = {
	dark: {
		background: "#0f1e2e",
		panel: "#152b40",
		border: "#2a4055",
		text: "#f7f3e9",
		muted: "#a8b7c4",
		accent: "#73c6b1",
		primary: "#73c6b1",
		gold: "#d5ad6f",
		positive: "#73c6b1",
		negative: "#e3a08f",
	},
	light: {
		background: "#f7f3e9",
		panel: "#fcfaf3",
		border: "#d9d2c2",
		text: "#14212e",
		muted: "#6d777d",
		accent: "#08765d",
		primary: "#08765d",
		gold: "#b3884a",
		positive: "#08765d",
		negative: "#b44933",
	},
};

const CARD_WIDTH = 1000;
const CARD_HEIGHT = 740;
const PAD = 48;
const COLUMNS = 3;
const COLUMN_WIDTH = (CARD_WIDTH - PAD * 2) / COLUMNS;
const PROJECTION_PRINCIPAL = 1_000_000_000;
const PROJECTION_YEARS = 5;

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

/** Compact dollar label for the illustrative projection ("$1.20B"). */
function compactUsd(value: number): string {
	if (!Number.isFinite(value)) return "—";
	const abs = Math.abs(value);
	if (abs >= 1e15) return `$${value.toExponential(1)}`;
	const units: Array<[number, string]> = [
		[1e12, "T"],
		[1e9, "B"],
		[1e6, "M"],
		[1e3, "K"],
	];
	for (const [size, suffix] of units) {
		if (abs >= size) {
			const scaled = abs / size;
			const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
			return `$${scaled.toFixed(digits)}${suffix}`;
		}
	}
	return `$${abs.toFixed(0)}`;
}

/**
 * The selected stacked wordmark: "Blasted" above "Stocks." in serif, with
 * the final word in emerald and a gold full stop. Falls back to one line when
 * the fund has a single-word display name. The stats card is rasterised server
 * side, so it names a locally available serif rather than relying on webfonts.
 */
function wordmarkMarkup(displayName: string, palette: CardPalette): string {
	const name = displayName.trim();
	if (!name) return "";
	const lastSpace = name.lastIndexOf(" ");
	const typeStyle =
		'font-family="DejaVu Serif, Georgia, serif" font-size="30" font-weight="400" letter-spacing="-1"';
	if (lastSpace === -1) {
		return `<text x="${PAD}" y="64" fill="${palette.text}" ${typeStyle}>${escapeXml(name)}<tspan fill="${palette.gold}">.</tspan></text>`;
	}
	const lead = name.slice(0, lastSpace);
	const tail = name.slice(lastSpace + 1);
	return `<text x="${PAD}" y="52" fill="${palette.text}" ${typeStyle}>${escapeXml(lead)}</text>
	<text x="${PAD}" y="82" fill="${palette.primary}" ${typeStyle}>${escapeXml(tail)}<tspan fill="${palette.gold}">.</tspan></text>`;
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

/**
 * Illustrative projection: what the current CAGR would turn a fixed $1B into
 * over one year, plus the implied monthly compounding gain and a monthly
 * growth path. This is a rate illustration, not fund data: the principal is a
 * fixed round number, never a figure read from the book. It is deliberately
 * labelled illustrative and is skipped when there is no CAGR to compound.
 */
function projectionMarkup(
	cagrPct: number | null,
	palette: CardPalette,
): string {
	const panelX = PAD;
	const panelY = 484;
	const panelWidth = CARD_WIDTH - PAD * 2;
	const panelHeight = 180;
	const panel = `<rect x="${panelX}" y="${panelY}" width="${panelWidth}" height="${panelHeight}" rx="16" fill="${palette.panel}" stroke="${palette.border}"/>`;
	const kicker = (text: string) =>
		`<text x="${PAD + 24}" y="520" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.5">${escapeXml(text)}</text>`;

	if (cagrPct === null || !Number.isFinite(cagrPct)) {
		return `${panel}
	${kicker("ILLUSTRATIVE PROJECTION")}
	<text x="${PAD + 24}" y="566" fill="${palette.text}" font-size="32" font-weight="800">No projection yet</text>
	<text x="${PAD + 24}" y="594" fill="${palette.muted}" font-size="13">Compounding needs at least a day of track record.</text>`;
	}

	const factor = 1 + cagrPct / 100;
	if (!Number.isFinite(factor) || factor <= 0) {
		return `${panel}
	${kicker("ILLUSTRATIVE PROJECTION")}
	<text x="${PAD + 24}" y="566" fill="${palette.text}" font-size="32" font-weight="800">No projection yet</text>
	<text x="${PAD + 24}" y="594" fill="${palette.muted}" font-size="13">The current CAGR cannot be compounded from this unit price.</text>`;
	}

	const projected = PROJECTION_PRINCIPAL * factor;
	const projectedHorizon = PROJECTION_PRINCIPAL * factor ** PROJECTION_YEARS;
	const monthly = PROJECTION_PRINCIPAL * (factor ** (1 / 12) - 1);
	const monthlySign = monthly >= 0 ? "+" : "−";
	const growthColor = monthly >= 0 ? palette.positive : palette.negative;
	const caveat =
		"Illustrative only — compounded at today's CAGR, not a forecast.";

	// Month 0..60 of $1B compounding at the current CAGR. A one-year chart
	// would look almost straight at these rates (the exponential sits only
	// ~0.5% below the chord at the midpoint); five years shows the curve.
	// The chart is scaled to its own range so a flat 0% CAGR still renders as
	// a clean baseline.
	const chart = {
		x: 606,
		y: 508,
		width: 318,
		height: 110,
	};
	const horizonMonths = PROJECTION_YEARS * 12;
	const values = Array.from(
		{ length: horizonMonths + 1 },
		(_, month) => PROJECTION_PRINCIPAL * factor ** (month / 12),
	);
	const min = Math.min(...values);
	const max = Math.max(...values);
	const span = max - min || 1;
	const stepX = chart.width / (values.length - 1);
	const yFor = (value: number) =>
		chart.y + chart.height - ((value - min) / span) * chart.height;
	const line = values
		.map(
			(value, index) =>
				`${index === 0 ? "M" : "L"}${(chart.x + index * stepX).toFixed(1)} ${yFor(value).toFixed(1)}`,
		)
		.join(" ");
	const area = `${line} L${(chart.x + chart.width).toFixed(1)} ${chart.y + chart.height} L${chart.x} ${chart.y + chart.height} Z`;
	const last = values[values.length - 1] ?? PROJECTION_PRINCIPAL;
	const oneYearX = chart.x + (12 / horizonMonths) * chart.width;
	const oneYearY = yFor(projected);
	const chartMarkup = `
	<path d="${area}" fill="${growthColor}" fill-opacity="0.10"/>
	<path d="${line}" fill="none" stroke="${growthColor}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
	<circle cx="${(chart.x + chart.width).toFixed(1)}" cy="${yFor(last).toFixed(1)}" r="4" fill="${growthColor}"/>
	<line x1="${oneYearX.toFixed(1)}" y1="${chart.y}" x2="${oneYearX.toFixed(1)}" y2="${chart.y + chart.height}" stroke="${palette.muted}" stroke-opacity="0.35" stroke-dasharray="3 5"/>
	<circle cx="${oneYearX.toFixed(1)}" cy="${oneYearY.toFixed(1)}" r="3" fill="${palette.text}" stroke="${palette.panel}" stroke-width="1"/>
	<text x="${(oneYearX + 6).toFixed(1)}" y="${(oneYearY - 6).toFixed(1)}" fill="${palette.muted}" font-size="9">1 YEAR</text>
	<text x="${chart.x}" y="${chart.y + chart.height + 20}" fill="${palette.muted}" font-size="10">NOW</text>
	<text x="${chart.x + chart.width}" y="${chart.y + chart.height + 20}" fill="${palette.muted}" font-size="10" text-anchor="end">${PROJECTION_YEARS} YEARS</text>`;

	return `${panel}
	${kicker("IF YOU PUT IN $1B TODAY")}
	<text x="${PAD + 24}" y="566" fill="${palette.text}" font-size="32" font-weight="800">≈ ${escapeXml(compactUsd(projected))} in 1 year</text>
	<text x="${PAD + 24}" y="594" fill="${palette.muted}" font-size="13">${escapeXml(`${monthlySign}${compactUsd(Math.abs(monthly))} a month in value at today's ${signedPct(cagrPct)} CAGR`)}</text>
	<text x="${PAD + 24}" y="614" fill="${palette.muted}" font-size="12">5-year path: ${escapeXml(compactUsd(projectedHorizon))}</text>
	<text x="${PAD + 24}" y="632" fill="${palette.muted}" font-size="11">${escapeXml(caveat)}</text>
${chartMarkup}`;
}

/** Renders the public fund summary as a standalone SVG document. */
export function renderCapitalStatsCard(input: CapitalStatsCardInput): string {
	const { summary, performance = [], theme = "light" } = input;
	const palette = THEMES[theme];
	const days = summary.daysRunning;
	const cagrTone =
		summary.cagrSinceInceptionPct === null
			? palette.text
			: summary.cagrSinceInceptionPct >= 0
				? palette.positive
				: palette.negative;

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
			label: "GROWTH OF $1",
			value: usd(summary.navPerUnit),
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
			const labelY = 360 + row * 72;
			const valueY = labelY + 28;
			return `
		<text x="${x}" y="${labelY}" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.6">${escapeXml(cell.label)}</text>
		<text x="${x}" y="${valueY}" fill="${cell.tone ?? palette.text}" font-size="24" font-weight="700">${escapeXml(cell.value)}</text>`;
		})
		.join("");

	const spark = sparklineMarkup(
		performance,
		{ x: PAD, y: 230, width: CARD_WIDTH - PAD * 2, height: 78 },
		palette,
	);
	const firstLabel = shortDate(performance[0]?.capturedAtIso ?? "");
	const lastLabel = shortDate(
		performance[performance.length - 1]?.capturedAtIso ?? "",
	);
	const rangeMarkup = spark
		? `
	<text x="${PAD}" y="326" fill="${palette.muted}" font-size="10">${escapeXml(firstLabel)}</text>
	<text x="${CARD_WIDTH - PAD}" y="326" fill="${palette.muted}" font-size="10" text-anchor="end">${escapeXml(lastLabel)} · daily</text>`
		: "";

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" font-family="DejaVu Sans, Verdana, Arial, sans-serif" role="img" aria-label="Blasted Stocks fund statistics">
	<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="24" fill="${palette.background}"/>
	<rect x="1" y="1" width="${CARD_WIDTH - 2}" height="${CARD_HEIGHT - 2}" rx="23" fill="none" stroke="${palette.border}"/>
	${wordmarkMarkup(summary.displayName, palette)}
	<text x="${PAD}" y="102" fill="${palette.muted}" font-size="12">Managed Torn City stock fund</text>
	<text x="${CARD_WIDTH - PAD}" y="102" fill="${palette.muted}" font-size="12" text-anchor="end">as of ${escapeXml(asOf(summary.asOfIso))}</text>

	<line x1="${PAD}" y1="116" x2="${CARD_WIDTH - PAD}" y2="116" stroke="${palette.border}"/>

	<text x="${PAD}" y="152" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.6">CAGR</text>
	<text x="${PAD}" y="200" fill="${cagrTone}" font-family="DejaVu Serif, Georgia, serif" font-size="64" font-weight="400" letter-spacing="-1.5">${escapeXml(signedPct(summary.cagrSinceInceptionPct))}</text>
	<text x="${CARD_WIDTH - PAD}" y="152" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.6" text-anchor="end">${days === null ? "NO TRACK RECORD YET" : `${days} DAYS RUNNING`}</text>
	<text x="${CARD_WIDTH - PAD}" y="176" fill="${palette.muted}" font-size="12" text-anchor="end">Past performance is not a promise</text>
${spark}${rangeMarkup}

${cellMarkup}

${projectionMarkup(summary.cagrSinceInceptionPct, palette)}

	<line x1="${PAD}" y1="688" x2="${CARD_WIDTH - PAD}" y2="688" stroke="${palette.border}"/>
	<text x="${PAD}" y="714" fill="${palette.muted}" font-size="11">Growth of $1 starts at $1.00. Deposits and withdrawals buy or redeem units at the unit price, so they do not move it.</text>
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
	theme: CapitalCardTheme = "light",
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
	theme: CapitalCardTheme = "light",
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
	theme: CapitalCardTheme = "light",
): Promise<string> {
	const cached = cardMemo.get(theme);
	if (cached && Date.now() - cached.at < CARD_MEMO_MS) return cached.svg;
	const svg = await renderPublicCardSvg(theme);
	cardMemo.set(theme, { at: Date.now(), svg });
	return svg;
}
