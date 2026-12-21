/**
 * Shareable stats card for Blasted Stocks.
 *
 * Renders the public fund figures as a self-contained SVG so the API can serve
 * it at a stable URL and forums/Discord can embed the PNG. The renderer itself
 * is a pure display string: no book-money arithmetic. Cash figures never reach
 * it: `renderPublicCardSvg` zeroes every private money field before rendering,
 * and the card only prints the unit price, rates, percentages and ratios that
 * already appear on the public fund page.
 *
 * The composition mirrors that page: a CAGR hero with the unit price beneath
 * it on the left, the Fund pulse 2x2 rail on the right, and the illustrative
 * $1B principal projection below (numbers only, no growth-path graph).
 */
import { Resvg } from "@resvg/resvg-js";
import {
	CAPITAL_CALMAR_MIN_DRAWDOWN_PCT,
	type CapitalSummary,
} from "@sentinel/schemas";

import { getCapitalSummary } from "./capital-service";

export type CapitalCardTheme = "dark" | "light";

export interface CapitalStatsCardInput {
	summary: CapitalSummary;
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
	/** Fund pulse's band-based "weak / decent" tone. */
	warning: string;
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
		warning: "#d5ad6f",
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
		warning: "#a9772f",
	},
};

const CARD_WIDTH = 1000;
const CARD_HEIGHT = 700;
const PAD = 48;
/** Right-hand Fund pulse rail, mirroring the public fund page's aside. */
const PULSE_X = 660;
const PULSE_Y = 134;
const PULSE_WIDTH = CARD_WIDTH - PAD - PULSE_X;
const PULSE_PAD = 22;
const PULSE_COLUMN_GAP = 16;
const PULSE_COLUMN_WIDTH = (PULSE_WIDTH - PULSE_PAD * 2 - PULSE_COLUMN_GAP) / 2;
const PULSE_HEIGHT = 262;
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

/** KPI thresholds mirrored from web/stocks/src/lib/kpi.ts (Fund pulse). */
const SHARPE_BANDS = { decent: 3, good: 4.5, excellent: 6 };
const CALMAR_BANDS = { decent: 5, good: 10, excellent: 15 };

/** Same band tone the web Fund pulse applies to Sharpe and Calmar. */
function kpiTone(
	value: number | null,
	bands: { decent: number; good: number; excellent: number },
	palette: CardPalette,
): string {
	if (value === null || !Number.isFinite(value)) return palette.text;
	if (value < 0) return palette.negative;
	return value >= bands.good ? palette.positive : palette.warning;
}

function asOf(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return "now";
	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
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

function signedPct(value: number, digits = 2): string {
	return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

/**
 * Illustrative projection: what the current CAGR would turn a fixed $1B into
 * over one year, plus the implied monthly compounding gain and the five-year
 * value. This is a rate illustration, not fund data: the principal is a fixed
 * round number, never read from the book. It is deliberately labelled
 * illustrative and is skipped when there is no CAGR to compound. There is no
 * chart — just the projected figures.
 */
function projectionMarkup(
	cagrPct: number | null,
	palette: CardPalette,
): string {
	const panelX = PAD;
	const panelY = 418;
	const panelWidth = CARD_WIDTH - PAD * 2;
	const panelHeight = 184;
	const panel = `<rect x="${panelX}" y="${panelY}" width="${panelWidth}" height="${panelHeight}" rx="16" fill="${palette.panel}" stroke="${palette.border}"/>`;
	const kicker = (text: string) =>
		`<text x="${PAD + 24}" y="448" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.5">${escapeXml(text)}</text>`;

	if (cagrPct === null || !Number.isFinite(cagrPct)) {
		return `${panel}
	${kicker("ILLUSTRATIVE PROJECTION")}
	<text x="${PAD + 24}" y="494" fill="${palette.text}" font-size="32" font-weight="700">No projection yet</text>
	<text x="${PAD + 24}" y="520" fill="${palette.muted}" font-size="13">Compounding needs at least a day of track record.</text>`;
	}

	const factor = 1 + cagrPct / 100;
	if (!Number.isFinite(factor) || factor <= 0) {
		return `${panel}
	${kicker("ILLUSTRATIVE PROJECTION")}
	<text x="${PAD + 24}" y="494" fill="${palette.text}" font-size="32" font-weight="700">No projection yet</text>
	<text x="${PAD + 24}" y="520" fill="${palette.muted}" font-size="13">The current CAGR cannot be compounded from this unit price.</text>`;
	}

	const projected = PROJECTION_PRINCIPAL * factor;
	const projectedHorizon = PROJECTION_PRINCIPAL * factor ** PROJECTION_YEARS;
	const monthly = PROJECTION_PRINCIPAL * (factor ** (1 / 12) - 1);
	const monthlySign = monthly >= 0 ? "+" : "−";
	const caveat =
		"Illustrative only — compounded at today's CAGR, not a forecast.";

	return `${panel}
	${kicker("IF YOU PUT IN $1B TODAY")}
	<text x="${PAD + 24}" y="494" fill="${palette.text}" font-size="34" font-weight="700">≈ ${escapeXml(compactUsd(projected))} in 1 year</text>
	<text x="${PAD + 24}" y="522" fill="${palette.muted}" font-size="13">${escapeXml(`${monthlySign}${compactUsd(Math.abs(monthly))} a month in value at today's ${signedPct(cagrPct)} CAGR`)}</text>
	<text x="${PAD + 24}" y="544" fill="${palette.muted}" font-size="13">5-year path: ${escapeXml(compactUsd(projectedHorizon))}</text>
	<text x="${PAD + 24}" y="570" fill="${palette.muted}" font-size="11">${escapeXml(caveat)}</text>`;
}

/**
 * The Fund pulse rail, laid out like the public fund page: serif heading with
 * a record pill, then a 2x2 grid of label / serif figure / plain-language hint
 * (Growth since first fill, max drawdown, Sharpe, Calmar).
 */
function pulseMarkup(summary: CapitalSummary, palette: CardPalette): string {
	const days = summary.daysRunning;
	const recordLabel = days === null ? "NO RECORD YET" : `${days}-DAY RECORD`;
	const pillWidth = Math.round(recordLabel.length * 6.2 + 18);
	const pillRight = PULSE_X + PULSE_WIDTH - PULSE_PAD;
	const pillX = pillRight - pillWidth;
	const col1 = PULSE_X + PULSE_PAD;
	const col2 = col1 + PULSE_COLUMN_WIDTH + PULSE_COLUMN_GAP;
	const calmar =
		(summary.maxDrawdownPct ?? 0) < CAPITAL_CALMAR_MIN_DRAWDOWN_PCT
			? null
			: summary.calmarSinceInception;

	const metrics: Array<{
		x: number;
		labelLines: string[];
		labelY: number;
		value: string;
		tone: string;
		valueY: number;
		hintLines: string[];
		hintY: number;
	}> = [
		{
			x: col1,
			labelLines: ["GROWTH SINCE", "FIRST FILL"],
			labelY: 210,
			value: magnitudePct(summary.sinceInceptionReturnPct),
			tone:
				(summary.sinceInceptionReturnPct ?? 0) >= 0
					? palette.positive
					: palette.negative,
			valueY: 254,
			hintLines: ["Unit-price return"],
			hintY: 272,
		},
		{
			x: col2,
			labelLines: ["MAX DRAWDOWN"],
			labelY: 210,
			value: magnitudePct(summary.maxDrawdownPct),
			tone: palette.text,
			valueY: 254,
			hintLines: ["Peak to trough"],
			hintY: 272,
		},
		{
			x: col1,
			labelLines: ["SHARPE"],
			labelY: 312,
			value: ratio(summary.sharpeSinceInception),
			tone: kpiTone(summary.sharpeSinceInception, SHARPE_BANDS, palette),
			valueY: 344,
			hintLines: ["Return per unit of risk"],
			hintY: 362,
		},
		{
			x: col2,
			labelLines: ["CALMAR"],
			labelY: 312,
			value: ratio(calmar),
			tone: kpiTone(calmar, CALMAR_BANDS, palette),
			valueY: 344,
			hintLines:
				calmar === null
					? ["Awaiting a real", "drawdown"]
					: ["CAGR ÷ max drawdown"],
			hintY: 362,
		},
	];

	const metricMarkup = metrics
		.map((metric) => {
			const label = metric.labelLines
				.map(
					(line, index) =>
						`<text x="${metric.x}" y="${metric.labelY + index * 14}" fill="${palette.muted}" font-size="10" font-weight="600" letter-spacing="1.2">${escapeXml(line)}</text>`,
				)
				.join("");
			const hint = metric.hintLines
				.map(
					(line, index) =>
						`<text x="${metric.x}" y="${metric.hintY + index * 14}" fill="${palette.muted}" font-size="10.5">${escapeXml(line)}</text>`,
				)
				.join("");
			return `
	${label}
	<text x="${metric.x}" y="${metric.valueY}" fill="${metric.tone}" font-family="DejaVu Serif, Georgia, serif" font-size="26" font-weight="400" letter-spacing="-0.6">${escapeXml(metric.value)}</text>
	${hint}`;
		})
		.join("");

	return `
	<rect x="${PULSE_X}" y="${PULSE_Y}" width="${PULSE_WIDTH}" height="${PULSE_HEIGHT}" rx="16" fill="${palette.panel}" stroke="${palette.border}"/>
	<text x="${col1}" y="172" fill="${palette.text}" font-family="DejaVu Serif, Georgia, serif" font-size="27" font-weight="400" letter-spacing="-0.6">Fund pulse</text>
	<rect x="${pillX}" y="147" width="${pillWidth}" height="20" rx="10" fill="none" stroke="${palette.border}"/>
	<text x="${(pillX + pillWidth / 2).toFixed(1)}" y="160.5" fill="${palette.muted}" font-size="8" font-weight="700" letter-spacing="0.9" text-anchor="middle">${escapeXml(recordLabel)}</text>${metricMarkup}`;
}

/** Renders the public fund summary as a standalone SVG document. */
export function renderCapitalStatsCard(input: CapitalStatsCardInput): string {
	const { summary, theme = "light" } = input;
	const palette = THEMES[theme];
	const days = summary.daysRunning;
	const cagrTone =
		summary.cagrSinceInceptionPct === null
			? palette.text
			: summary.cagrSinceInceptionPct >= 0
				? palette.positive
				: palette.negative;
	const recordPhrase =
		days === null ? "the record so far" : `a ${days}-day record`;

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" font-family="DejaVu Sans, Verdana, Arial, sans-serif" role="img" aria-label="Blasted Stocks fund statistics">
	<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="24" fill="${palette.background}"/>
	<rect x="1" y="1" width="${CARD_WIDTH - 2}" height="${CARD_HEIGHT - 2}" rx="23" fill="none" stroke="${palette.border}"/>
	${wordmarkMarkup(summary.displayName, palette)}
	<text x="${PAD}" y="102" fill="${palette.muted}" font-size="12">Managed Torn City stock fund</text>
	<text x="${CARD_WIDTH - PAD}" y="102" fill="${palette.muted}" font-size="12" text-anchor="end">as of ${escapeXml(asOf(summary.asOfIso))}</text>

	<line x1="${PAD}" y1="116" x2="${CARD_WIDTH - PAD}" y2="116" stroke="${palette.border}"/>

	<text x="${PAD}" y="152" fill="${palette.primary}" font-size="11" font-weight="700" letter-spacing="1.6">CAGR · ANNUALISED</text>
	<text x="${PAD}" y="234" fill="${cagrTone}" font-family="DejaVu Serif, Georgia, serif" font-size="78" font-weight="400" letter-spacing="-2.4">${escapeXml(magnitudePct(summary.cagrSinceInceptionPct))}</text>
	<text x="${PAD}" y="278" fill="${palette.text}"><tspan font-family="DejaVu Serif, Georgia, serif" font-size="27" letter-spacing="-0.5">${escapeXml(usd(summary.navPerUnit))}</tspan><tspan fill="${palette.muted}" font-size="13">  unit price  ·  ${escapeXml(magnitudePct(summary.sinceInceptionReturnPct))} since first fill</tspan></text>
	<text x="${PAD}" y="304" fill="${palette.muted}" font-size="12">Compound annual growth from the unit price: the yearly pace implied by</text>
	<text x="${PAD}" y="320" fill="${palette.muted}" font-size="12">${escapeXml(`today's figure. It is annualised, based on ${recordPhrase}, and is not a forecast.`)}</text>
	<text x="${PAD}" y="338" fill="${palette.muted}" font-size="11">Past performance is not a promise.</text>
${pulseMarkup(summary, palette)}

${projectionMarkup(summary.cagrSinceInceptionPct, palette)}

	<line x1="${PAD}" y1="640" x2="${CARD_WIDTH - PAD}" y2="640" stroke="${palette.border}"/>
	<text x="${PAD}" y="664" fill="${palette.muted}" font-size="11">Unit price is NAV per unit. Deposits and withdrawals buy or redeem units at the unit price, so they do not move it.</text>
	<text x="${CARD_WIDTH - PAD}" y="664" fill="${palette.muted}" font-size="11" font-weight="600" text-anchor="end">${summary.investorCount} investor${summary.investorCount === 1 ? "" : "s"}</text>
</svg>`;
}

/**
 * The card for the live public book, following the same fixed disclosure
 * policy as the public page: rates and percentages only, never cash figures.
 * The summary is zeroed defensively so a future cell cannot leak a money
 * figure by accident.
 */
export async function renderPublicCardSvg(
	theme: CapitalCardTheme = "light",
): Promise<string> {
	const { summary } = await getCapitalSummary("live");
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
		theme,
	});
}

/**
 * Rasterizes the card SVG at 3× for forums and Discord, which do not render
 * SVG inline. A 1× raster looks soft on retina displays and when scaled down;
 * 3000px wide keeps text crisp even when the embed is shown full-width.
 */
export function rasterizeCardPng(svg: string): Uint8Array<ArrayBuffer> {
	const png = new Resvg(svg, {
		fitTo: { mode: "width", value: 3000 },
		shapeRendering: 2,
		textRendering: 1,
		imageRendering: 0,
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
