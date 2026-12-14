/**
 * Shareable stats card for Blasted Stocks.
 *
 * Renders the public fund figures as a self-contained SVG so the API can serve
 * it at a stable URL and forums/Discord can embed the PNG. The renderer itself
 * is a pure display string: no money arithmetic. The `renderPublicCard*`
 * helpers below read the same summary as the public page, so the card cannot
 * leak a figure the page keeps private (AUM is passed through `showAum`).
 */
import { Resvg } from "@resvg/resvg-js";
import { getCapitalConfig } from "@sentinel/database";
import {
	CAPITAL_SHORT_TRACK_DAYS,
	type CapitalSummary,
} from "@sentinel/schemas";
import { formatCompactMoney, parseMoney } from "@sentinel/utils";

import { getCapitalSummary } from "./capital-service";

export type CapitalCardTheme = "dark" | "light";

export interface CapitalStatsCardInput {
	summary: CapitalSummary;
	/** False renders AUM as "Private", matching the public page. */
	showAum?: boolean;
	theme?: CapitalCardTheme;
}

interface CardPalette {
	background: string;
	panel: string;
	border: string;
	text: string;
	muted: string;
	accent: string;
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
		positive: "#059669",
		negative: "#dc2626",
	},
};

const CARD_WIDTH = 1000;
const CARD_HEIGHT = 420;
const PAD = 48;
const COLUMNS = 4;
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

function usd(value: string, digits = 4): string {
	const amount = Number(value);
	if (!Number.isFinite(amount)) return "—";
	return `$${amount.toLocaleString("en-US", {
		minimumFractionDigits: digits,
		maximumFractionDigits: digits,
	})}`;
}

function asOf(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return "now";
	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Renders the public fund summary as a standalone SVG document. */
export function renderCapitalStatsCard(input: CapitalStatsCardInput): string {
	const { summary, showAum = true, theme = "dark" } = input;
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
		{ label: "CALMAR", value: ratio(summary.calmarSinceInception) },
		{
			label: "DISTRIBUTIONS",
			value: formatCompactMoney(parseMoney(summary.cumulativePayouts)),
		},
		{ label: "INVESTORS", value: String(summary.investorCount) },
		{
			label: "AUM",
			value: showAum ? formatCompactMoney(parseMoney(summary.aum)) : "Private",
		},
	];

	const cellMarkup = cells
		.map((cell, index) => {
			const column = index % COLUMNS;
			const row = Math.floor(index / COLUMNS);
			const x = PAD + column * COLUMN_WIDTH;
			const labelY = 250 + row * 76;
			const valueY = labelY + 28;
			return `
		<text x="${x}" y="${labelY}" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.6">${escapeXml(cell.label)}</text>
		<text x="${x}" y="${valueY}" fill="${cell.tone ?? palette.text}" font-size="24" font-weight="700">${escapeXml(cell.value)}</text>`;
		})
		.join("");

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" role="img" aria-label="Blasted Stocks fund statistics">
	<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="24" fill="${palette.background}"/>
	<rect x="1" y="1" width="${CARD_WIDTH - 2}" height="${CARD_HEIGHT - 2}" rx="23" fill="none" stroke="${palette.border}"/>
	<rect x="${PAD}" y="${PAD}" width="8" height="44" rx="4" fill="${palette.accent}"/>
	<text x="${PAD + 22}" y="62" fill="${palette.text}" font-size="24" font-weight="800" letter-spacing="2.5">${escapeXml(summary.displayName.toUpperCase())}</text>
	<text x="${PAD + 22}" y="86" fill="${palette.muted}" font-size="12">Managed Torn City stock fund</text>
	<text x="${CARD_WIDTH - PAD}" y="62" fill="${palette.muted}" font-size="12" text-anchor="end">stocks.blasted-labs.tech</text>
	<text x="${CARD_WIDTH - PAD}" y="86" fill="${palette.muted}" font-size="12" text-anchor="end">as of ${escapeXml(asOf(summary.asOfIso))}</text>

	<line x1="${PAD}" y1="116" x2="${CARD_WIDTH - PAD}" y2="116" stroke="${palette.border}"/>

	<text x="${PAD}" y="152" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.6">UNIT PRICE</text>
	<text x="${PAD}" y="200" fill="${palette.text}" font-size="48" font-weight="800">${escapeXml(usd(summary.navPerUnit))}</text>
	<text x="${CARD_WIDTH - PAD}" y="152" fill="${palette.muted}" font-size="11" font-weight="600" letter-spacing="1.6" text-anchor="end">${days === null ? "NO TRACK RECORD YET" : `${days} DAYS RUNNING`}</text>
	<text x="${CARD_WIDTH - PAD}" y="176" fill="${palette.muted}" font-size="12" text-anchor="end">${shortTrack ? "Short track record: annualized figures are unreliable" : "Indicative · past performance is not a promise"}</text>

	${cellMarkup}

	<line x1="${PAD}" y1="366" x2="${CARD_WIDTH - PAD}" y2="366" stroke="${palette.border}"/>
	<text x="${PAD}" y="394" fill="${palette.muted}" font-size="11">Unit price starts at $1.00. Deposits and withdrawals buy or redeem units at that price, so they do not move it.</text>
	<text x="${CARD_WIDTH - PAD}" y="394" fill="${palette.accent}" font-size="11" text-anchor="end">blasted-labs.tech</text>
</svg>`;
}

/**
 * The card for the live public book, with the same privacy flags as the
 * public page. Calls the summary directly: a card needs no holdings, trades
 * or position history.
 */
export async function renderPublicCardSvg(
	theme: CapitalCardTheme = "dark",
): Promise<string> {
	const config = await getCapitalConfig("live");
	const { summary } = await getCapitalSummary("live");
	return renderCapitalStatsCard({
		summary: {
			...summary,
			aum: config.publicShowAum ? summary.aum : "0",
			positionsValue: config.publicShowAum ? summary.positionsValue : "0",
			cash: config.publicShowAum ? summary.cash : "0",
			cumulativeFees: config.publicShowFees ? summary.cumulativeFees : "0",
		},
		showAum: config.publicShowAum,
		theme,
	});
}

/** PNG version for forums and Discord, which do not render SVG inline. */
export async function renderPublicCardPng(
	theme: CapitalCardTheme = "dark",
): Promise<Uint8Array<ArrayBuffer>> {
	const svg = await renderPublicCardSvg(theme);
	const png = new Resvg(svg, {
		fitTo: { mode: "width", value: 1000 },
	})
		.render()
		.asPng();
	// Copy into an ArrayBuffer-backed view: Buffer's ArrayBufferLike backing is
	// not assignable to the DOM BodyInit type.
	return new Uint8Array(png);
}
