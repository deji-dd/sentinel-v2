/**
 * Monthly forum report for Blasted Stocks, rendered as one PNG attachment.
 *
 * The payload is built by the worker from public-safe figures only (unit
 * price, percentages, ratios, completed-term returns, fee schedule). This
 * module is a pure display layer: it never reads the database and never does
 * ledger arithmetic beyond laying out the numbers it was handed.
 *
 * Layout follows the cream/emerald fund-document identity: a masthead, a
 * four-tile headline row, the month's daily unit-price curve, a compact
 * month-by-month strip, the since-inception statistics, and the closed-term
 * table with the fee schedule underneath.
 */
import { Resvg } from "@resvg/resvg-js";
import type {
	CapitalMonthlyReport,
	CapitalMonthlyReportTrade,
} from "@sentinel/schemas";

const WIDTH = 1200;
const PAD = 64;
const CONTENT_WIDTH = WIDTH - PAD * 2; // 1072

const COLORS = {
	background: "#f7f3e9",
	panel: "#fcfaf3",
	border: "#d9d2c2",
	text: "#14212e",
	muted: "#6d777d",
	accent: "#08765d",
	gold: "#b3884a",
	positive: "#08765d",
	negative: "#b44933",
	warning: "#a9772f",
} as const;

/**
 * The UI's fonts, bundled so the report matches the site instead of falling
 * back to the container's DejaVu: DM Sans for body text and Newsreader for
 * the display serif. Both are loaded from local files by resvg below.
 */
const FONT_DIR = `${import.meta.dir}/../assets/fonts`;
const REPORT_FONT_FILES = [
	`${FONT_DIR}/DMSans-Regular.ttf`,
	`${FONT_DIR}/DMSans-Bold.ttf`,
	`${FONT_DIR}/Newsreader-Regular.ttf`,
];
const SANS = "DM Sans, sans-serif";
const SERIF = "Newsreader, DM Sans, serif";

const MONTHS_FULL = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
] as const;
const MONTHS_SHORT = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
] as const;

const XML_ESCAPES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&apos;",
};

function escapeXml(value: string): string {
	return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);
}

function truncate(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function signedPct(value: number | null, digits = 2): string {
	if (value === null || !Number.isFinite(value)) return "—";
	return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function unsignedPct(value: number | null, digits = 2): string {
	if (value === null || !Number.isFinite(value)) return "—";
	return `${value.toFixed(digits)}%`;
}

function ratio(value: number | null, digits = 2): string {
	if (value === null || !Number.isFinite(value)) return "—";
	return value.toFixed(digits);
}

function tone(value: number | null): string {
	if (value === null || !Number.isFinite(value)) return COLORS.muted;
	return value >= 0 ? COLORS.positive : COLORS.negative;
}

function dateLabel(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return "—";
	return `${date.getUTCDate()} ${MONTHS_SHORT[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

function shortDate(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return "";
	return `${date.getUTCDate()} ${MONTHS_SHORT[date.getUTCMonth()]}`;
}

function periodLabel(startIso: string, endIso: string): string {
	const start = new Date(startIso);
	const endExclusive = new Date(endIso);
	if (
		!Number.isFinite(start.getTime()) ||
		!Number.isFinite(endExclusive.getTime())
	) {
		return "";
	}
	const last = new Date(endExclusive.getTime() - 1);
	const sameMonth =
		start.getUTCFullYear() === last.getUTCFullYear() &&
		start.getUTCMonth() === last.getUTCMonth();
	if (sameMonth) {
		return `1–${last.getUTCDate()} ${MONTHS_FULL[last.getUTCMonth()]} ${last.getUTCFullYear()}`;
	}
	return `${start.getUTCDate()} ${MONTHS_FULL[start.getUTCMonth()]} ${start.getUTCFullYear()} – ${last.getUTCDate()} ${MONTHS_FULL[last.getUTCMonth()]} ${last.getUTCFullYear()}`;
}

interface TextOptions {
	size?: number;
	fill?: string;
	anchor?: "start" | "middle" | "end";
	weight?: number;
	spacing?: number;
	family?: string;
}

function text(
	x: number,
	y: number,
	value: string,
	options: TextOptions = {},
): string {
	const {
		size = 14,
		fill = COLORS.text,
		anchor = "start",
		weight = 400,
		spacing = 0,
		family = SANS,
	} = options;
	return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}" fill="${fill}" text-anchor="${anchor}" font-family="${family}" font-weight="${weight}" letter-spacing="${spacing}">${escapeXml(value)}</text>`;
}

function rule(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	color: string = COLORS.border,
	width = 1,
): string {
	return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="${width}"/>`;
}

function panel(
	x: number,
	y: number,
	width: number,
	height: number,
	options: { fill?: string; stroke?: string; radius?: number } = {},
): string {
	const { fill = COLORS.panel, stroke = COLORS.border, radius = 12 } = options;
	return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" fill="${fill}" stroke="${stroke}" stroke-width="1"/>`;
}

/** The month's daily unit-price closes as a compact line-and-area chart. */
function unitPriceChart(
	report: CapitalMonthlyReport,
	x: number,
	y: number,
	width: number,
	height: number,
): string {
	const points = report.series;
	if (points.length < 2) {
		return text(
			x + width / 2,
			y + height / 2,
			"Not enough daily closes to plot this month.",
			{ size: 14, fill: COLORS.muted, anchor: "middle" },
		);
	}
	const values = points.map((point) => point.navPerUnit);
	const min = Math.min(...values);
	const max = Math.max(...values);
	const span = max - min;
	const domainMin = span > 0 ? min : min - 0.000001;
	const domainMax = span > 0 ? max : max + 0.000001;
	const plotLeft = x + 24;
	const plotRight = x + width - 96;
	const plotTop = y + 20;
	const plotBottom = y + height - 34;
	const px = (index: number) =>
		plotLeft + (index / (points.length - 1)) * (plotRight - plotLeft);
	const py = (value: number) =>
		plotBottom -
		((value - domainMin) / (domainMax - domainMin)) * (plotBottom - plotTop);

	const parts: string[] = [];
	for (const value of [max, (max + min) / 2, min]) {
		const lineY = py(value);
		parts.push(
			`<line x1="${plotLeft}" y1="${lineY.toFixed(1)}" x2="${plotRight}" y2="${lineY.toFixed(1)}" stroke="${COLORS.border}" stroke-width="1" stroke-dasharray="3 5"/>`,
		);
		parts.push(
			text(plotRight + 10, lineY + 4, value.toFixed(6), {
				size: 11,
				fill: COLORS.muted,
			}),
		);
	}

	const linePath = points
		.map(
			(point, index) =>
				`${index === 0 ? "M" : "L"}${px(index).toFixed(1)} ${py(point.navPerUnit).toFixed(1)}`,
		)
		.join(" ");
	const areaPath = `${linePath} L${px(points.length - 1).toFixed(1)} ${plotBottom.toFixed(1)} L${px(0).toFixed(1)} ${plotBottom.toFixed(1)} Z`;
	parts.push(`<path d="${areaPath}" fill="${COLORS.accent}" opacity="0.07"/>`);
	parts.push(
		`<path d="${linePath}" fill="none" stroke="${COLORS.accent}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`,
	);
	for (const index of [0, points.length - 1]) {
		const point = points[index];
		if (!point) continue;
		parts.push(
			`<circle cx="${px(index).toFixed(1)}" cy="${py(point.navPerUnit).toFixed(1)}" r="4.5" fill="${COLORS.accent}" stroke="${COLORS.panel}" stroke-width="2"/>`,
		);
	}
	const first = points[0];
	const last = points[points.length - 1];
	if (first) {
		parts.push(
			text(plotLeft, plotBottom + 22, shortDate(first.capturedAtIso), {
				size: 12,
				fill: COLORS.muted,
			}),
		);
	}
	if (last) {
		parts.push(
			text(plotRight, plotBottom + 22, shortDate(last.capturedAtIso), {
				size: 12,
				fill: COLORS.muted,
				anchor: "end",
			}),
		);
	}
	return parts.join("");
}

function tradeRow(
	trade: CapitalMonthlyReportTrade,
	rowTop: number,
	index: number,
): string {
	const baseline = rowTop + 23;
	const parts: string[] = [];
	parts.push(
		text(PAD, baseline, truncate(trade.acronym, 8), {
			size: 15,
			weight: 700,
		}),
		text(PAD + 84, baseline, truncate(trade.name, 25), {
			size: 13,
			fill: COLORS.muted,
		}),
		text(574, baseline, dateLabel(trade.openedAtIso), {
			size: 13,
		}),
		text(716, baseline, dateLabel(trade.closedAtIso), {
			size: 13,
		}),
		text(890, baseline, `${trade.holdingDays}d`, {
			size: 13,
			anchor: "end",
		}),
		text(WIDTH - PAD, baseline, signedPct(trade.realizedPct), {
			size: 15,
			weight: 700,
			anchor: "end",
			fill: tone(trade.realizedPct),
		}),
	);
	if (index > 0) {
		parts.push(rule(PAD, rowTop, WIDTH - PAD, rowTop, COLORS.border, 1));
	}
	return parts.join("");
}

/**
 * Renders the report as a self-contained SVG. Pure and deterministic, so the
 * same payload always produces the same image (and the same ETag, if cached).
 */
export function renderCapitalMonthlyReportSvg(
	report: CapitalMonthlyReport,
): string {
	const body: string[] = [];

	// ── Masthead ─────────────────────────────────────────────────────────
	body.push(
		`<text x="${PAD}" y="64" fill="${COLORS.text}" font-family="${SERIF}" font-size="28" font-weight="400" letter-spacing="-0.9">Blasted</text>`,
		`<text x="${PAD}" y="92" fill="${COLORS.accent}" font-family="${SERIF}" font-size="28" font-weight="400" letter-spacing="-0.9">Stocks<tspan fill="${COLORS.gold}">.</tspan></text>`,
		text(WIDTH - PAD, 78, "MONTHLY REPORT", {
			size: 12,
			fill: COLORS.muted,
			anchor: "end",
			weight: 700,
			spacing: 1.8,
		}),
		rule(PAD, 112, WIDTH - PAD, 112),
	);

	body.push(
		text(PAD, 162, report.monthLabel.toUpperCase(), {
			size: 14,
			fill: COLORS.accent,
			weight: 700,
			spacing: 2.2,
		}),
		text(PAD, 236, "Monthly report.", {
			size: 66,
			family: SERIF,
			weight: 400,
		}),
		text(
			PAD,
			270,
			`${periodLabel(report.periodStartIso, report.periodEndIso)}${report.openingFromPar ? " · first month, opened at par" : ""}`,
			{ size: 15, fill: COLORS.muted },
		),
	);

	// ── Four headline tiles ──────────────────────────────────────────────
	let y = 306;
	body.push(rule(PAD, y, WIDTH - PAD, y, COLORS.text, 1.2));
	const headlineBottom = y + 172;
	body.push(rule(PAD, headlineBottom, WIDTH - PAD, headlineBottom));
	const tileWidth = CONTENT_WIDTH / 4;
	const headlineTiles: Array<{
		label: string;
		value: string;
		color: string;
		note: string;
	}> = [
		{
			label: "MONTH RETURN",
			value: signedPct(report.monthReturnPct),
			color: tone(report.monthReturnPct),
			note: `${report.unitPriceOpen} → ${report.unitPriceClose}`,
		},
		{
			label: "UNIT PRICE",
			value: report.unitPriceClose,
			color: COLORS.text,
			note: "Daily close, month end",
		},
		{
			label: "MAX DRAWDOWN",
			value: unsignedPct(report.monthMaxDrawdownPct),
			color: COLORS.text,
			note: "Peak-to-trough, daily close",
		},
		{
			label: "TRACK RECORD",
			value: `${report.sinceInception.days} days`,
			color: COLORS.text,
			note: "Since first fill",
		},
	];
	headlineTiles.forEach((tile, index) => {
		const x = PAD + index * tileWidth;
		if (index > 0) {
			body.push(rule(x, y + 18, x, headlineBottom - 18));
		}
		const innerX = x + (index === 0 ? 0 : 22);
		body.push(
			text(innerX, y + 36, tile.label, {
				size: 12,
				fill: COLORS.muted,
				weight: 700,
				spacing: 1.4,
			}),
			text(innerX, y + 92, tile.value, {
				size: 40,
				fill: tile.color,
				family: SERIF,
			}),
			text(innerX, y + 124, tile.note, {
				size: 12,
				fill: COLORS.muted,
			}),
		);
	});

	// ── Eight detailed month stats (4 × 2) ──────────────────────────────
	y = 494;
	const statGap = 12;
	const statWidth = (CONTENT_WIDTH - statGap * 3) / 4;
	const statHeight = 82;
	const stats: Array<{ label: string; value: string; color: string }> = [
		{
			label: "BEST DAY",
			value: signedPct(report.bestDayPct),
			color: tone(report.bestDayPct),
		},
		{
			label: "WORST DAY",
			value: signedPct(report.worstDayPct),
			color: tone(report.worstDayPct),
		},
		{
			label: "POSITIVE DAYS",
			value: `${report.positiveDays} / ${report.observedDays}`,
			color: COLORS.text,
		},
		{
			label: "CLOSED TRADES",
			value: String(report.closedTradeCount),
			color: COLORS.text,
		},
		{
			label: "WIN RATE",
			value: unsignedPct(report.winRatePct),
			color: COLORS.text,
		},
		{
			label: "AVG. CLOSED TRADE",
			value: signedPct(report.averageClosedPct),
			color: tone(report.averageClosedPct),
		},
		{
			label: "AVG. HOLDING PERIOD",
			value:
				report.averageHoldingDays !== null
					? `${report.averageHoldingDays.toFixed(1)} days`
					: "—",
			color: COLORS.text,
		},
		{
			label: "INVESTOR ACCOUNTS",
			value: report.investorCount !== null ? String(report.investorCount) : "—",
			color: COLORS.text,
		},
	];
	stats.forEach((stat, index) => {
		const col = index % 4;
		const row = Math.floor(index / 4);
		const x = PAD + col * (statWidth + statGap);
		const top = y + row * (statHeight + statGap);
		body.push(
			panel(x, top, statWidth, statHeight, { radius: 10 }),
			text(x + 16, top + 27, stat.label, {
				size: 10.5,
				fill: COLORS.muted,
				weight: 700,
				spacing: 1.1,
			}),
			text(x + 16, top + 63, stat.value, {
				size: 25,
				fill: stat.color,
				family: SERIF,
			}),
		);
	});

	// ── Unit-price chart ────────────────────────────────────────────────
	y = y + statHeight * 2 + statGap + 26;
	const chartHeight = 286;
	body.push(panel(PAD, y, CONTENT_WIDTH, chartHeight));
	body.push(
		text(PAD + 24, y + 32, "UNIT PRICE · DAILY CLOSE", {
			size: 12,
			fill: COLORS.muted,
			weight: 700,
			spacing: 1.4,
		}),
		text(
			WIDTH - PAD - 24,
			y + 32,
			`${report.unitPriceOpen} → ${report.unitPriceClose}`,
			{
				size: 12,
				fill: COLORS.muted,
				anchor: "end",
			},
		),
		unitPriceChart(
			report,
			PAD + 12,
			y + 48,
			CONTENT_WIDTH - 24,
			chartHeight - 62,
		),
	);

	// ── Month by month ──────────────────────────────────────────────────
	y += chartHeight + 24;
	if (report.monthlyHistory.length > 0) {
		body.push(
			text(PAD, y + 14, "MONTH BY MONTH", {
				size: 12,
				fill: COLORS.accent,
				weight: 700,
				spacing: 1.6,
			}),
		);
		const cellWidth = CONTENT_WIDTH / report.monthlyHistory.length;
		const cellTop = y + 26;
		report.monthlyHistory.forEach((month, index) => {
			const cx = PAD + index * cellWidth;
			if (index > 0) {
				body.push(rule(cx, cellTop + 6, cx, cellTop + 54));
			}
			body.push(
				text(cx + cellWidth / 2, cellTop + 18, month.label.toUpperCase(), {
					size: 11,
					fill: COLORS.muted,
					anchor: "middle",
					weight: 700,
					spacing: 1.3,
				}),
				text(cx + cellWidth / 2, cellTop + 48, signedPct(month.returnPct), {
					size: 24,
					fill: tone(month.returnPct),
					anchor: "middle",
					family: SERIF,
				}),
			);
		});
		y = cellTop + 62;
	}

	// ── Since inception ─────────────────────────────────────────────────
	y += 6;
	body.push(
		text(PAD, y + 14, "SINCE INCEPTION · UNIT-PRICE RETURN", {
			size: 12,
			fill: COLORS.accent,
			weight: 700,
			spacing: 1.6,
		}),
	);
	const stripTop = y + 26;
	const stripHeight = 88;
	body.push(panel(PAD, stripTop, CONTENT_WIDTH, stripHeight));
	const since = report.sinceInception;
	const sinceCells: Array<{ label: string; value: string; color: string }> = [
		{
			label: "TOTAL RETURN",
			value: signedPct(since.returnPct),
			color: tone(since.returnPct),
		},
		{
			label: "CAGR",
			value: signedPct(since.cagrPct),
			color: tone(since.cagrPct),
		},
		{
			label: "MAX DRAWDOWN",
			value: unsignedPct(since.maxDrawdownPct),
			color: COLORS.text,
		},
		{ label: "SHARPE", value: ratio(since.sharpe), color: COLORS.text },
		{ label: "CALMAR", value: ratio(since.calmar), color: COLORS.text },
	];
	const sinceWidth = CONTENT_WIDTH / sinceCells.length;
	sinceCells.forEach((cell, index) => {
		const cx = PAD + index * sinceWidth;
		if (index > 0) {
			body.push(rule(cx, stripTop + 14, cx, stripTop + stripHeight - 14));
		}
		body.push(
			text(cx + 18, stripTop + 30, cell.label, {
				size: 10.5,
				fill: COLORS.muted,
				weight: 700,
				spacing: 1.1,
			}),
			text(cx + 18, stripTop + 66, cell.value, {
				size: 25,
				fill: cell.color,
				family: SERIF,
			}),
		);
	});
	y = stripTop + stripHeight + 26;

	// ── Closed trades ───────────────────────────────────────────────────
	body.push(
		text(PAD, y + 14, `CLOSED TRADES · ${report.monthLabel.toUpperCase()}`, {
			size: 12,
			fill: COLORS.accent,
			weight: 700,
			spacing: 1.6,
		}),
		text(WIDTH - PAD, y + 14, "return on total buy cost", {
			size: 11,
			fill: COLORS.muted,
			anchor: "end",
		}),
	);
	const tableTop = y + 26;
	if (report.closedTrades.length === 0) {
		body.push(
			panel(PAD, tableTop, CONTENT_WIDTH, 54, { radius: 10 }),
			text(
				PAD + 18,
				tableTop + 33,
				`No positions were closed in ${report.monthLabel}.`,
				{ size: 14, fill: COLORS.muted },
			),
		);
		y = tableTop + 54;
	} else {
		const headerBaseline = tableTop + 22;
		body.push(
			text(PAD, headerBaseline, "STOCK", {
				size: 10.5,
				fill: COLORS.muted,
				weight: 700,
				spacing: 1.1,
			}),
			text(574, headerBaseline, "OPENED", {
				size: 10.5,
				fill: COLORS.muted,
				weight: 700,
				spacing: 1.1,
			}),
			text(716, headerBaseline, "CLOSED", {
				size: 10.5,
				fill: COLORS.muted,
				weight: 700,
				spacing: 1.1,
			}),
			text(890, headerBaseline, "HELD", {
				size: 10.5,
				fill: COLORS.muted,
				weight: 700,
				spacing: 1.1,
				anchor: "end",
			}),
			text(WIDTH - PAD, headerBaseline, "RETURN", {
				size: 10.5,
				fill: COLORS.muted,
				weight: 700,
				spacing: 1.1,
				anchor: "end",
			}),
			rule(PAD, tableTop + 30, WIDTH - PAD, tableTop + 30),
		);
		const visible = [...report.closedTrades]
			.sort((a, b) => b.closedAtIso.localeCompare(a.closedAtIso))
			.slice(0, 8);
		let rowTop = tableTop + 30;
		visible.forEach((trade, index) => {
			body.push(tradeRow(trade, rowTop, index));
			rowTop += 34;
		});
		const hidden = report.closedTradeCount - visible.length;
		if (hidden > 0) {
			body.push(
				text(
					WIDTH - PAD,
					rowTop + 28,
					`Showing the most recent ${visible.length} of ${report.closedTradeCount} closed trades — full list on the fund page.`,
					{ size: 12, fill: COLORS.muted, anchor: "end" },
				),
			);
			rowTop += 38;
		}
		y = rowTop + 16;
	}

	// ── Footer ──────────────────────────────────────────────────────────
	const height = Math.ceil(y + 120);
	const footerRule = height - 66;
	body.push(
		rule(PAD, footerRule, WIDTH - PAD, footerRule),
		text(PAD, footerRule + 24, `Blasted Stocks • ${report.monthLabel}`, {
			size: 11,
			fill: COLORS.muted,
		}),
		text(
			WIDTH - PAD,
			footerRule + 24,
			`Generated ${dateLabel(report.generatedAtIso)}`,
			{
				size: 11,
				fill: COLORS.muted,
				anchor: "end",
			},
		),
	);

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="Blasted Stocks monthly report for ${escapeXml(report.monthLabel)}"><rect width="${WIDTH}" height="${height}" fill="${COLORS.background}"/>${body.join("")}</svg>`;
}

/** Rasterizes at 2× so the PNG stays sharp when a forum scales it down. */
export function rasterizeMonthlyReportPng(
	svg: string,
): Uint8Array<ArrayBuffer> {
	const png = new Resvg(svg, {
		fitTo: { mode: "width", value: WIDTH * 2 },
		shapeRendering: 2,
		textRendering: 1,
		imageRendering: 0,
		font: {
			fontFiles: REPORT_FONT_FILES,
			loadSystemFonts: false,
			defaultFontFamily: "DM Sans",
		},
	})
		.render()
		.asPng();
	return new Uint8Array(png);
}

/** The PNG attachment the bot sends; file name is stable per month. */
export function generateCapitalMonthlyReportPng(report: CapitalMonthlyReport): {
	png: Uint8Array<ArrayBuffer>;
	fileName: string;
} {
	return {
		png: rasterizeMonthlyReportPng(renderCapitalMonthlyReportSvg(report)),
		fileName: `blasted-stocks-monthly-${report.monthKey}.png`,
	};
}
