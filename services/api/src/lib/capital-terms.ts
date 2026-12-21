/**
 * Shareable risks & terms image for Blasted Stocks.
 *
 * The content is rendered on the server from the live fund configuration, so
 * the fee schedule, withdrawal fee, exit fee, deposit minimum and entry date
 * cannot drift from what the API actually charges. Served at /terms.svg and
 * /terms.png on the stocks host (canonical paths under /v2/capital/public).
 */
import { Resvg } from "@resvg/resvg-js";
import { getCapitalConfig } from "@sentinel/database";
import {
	CAPITAL_ENTRY_OPENS_AT_LABEL,
	CAPITAL_MIN_INITIAL_DEPOSIT,
	isCapitalEntryOpen,
} from "@sentinel/utils";

import { escapeXml } from "./capital-card";
import {
	CAPITAL_WITHDRAWAL_QUOTE_TTL_MINUTES,
	getCapitalSummary,
} from "./capital-service";

const WIDTH = 1200;
const PAD = 72;
const CONTENT_WIDTH = WIDTH - PAD * 2;

const COLORS = {
	background: "#f7f3e9",
	panel: "#fcfaf3",
	border: "#d9d2c2",
	text: "#14212e",
	muted: "#6d777d",
	primary: "#08765d",
	gold: "#b3884a",
} as const;

const SERIF = "DejaVu Serif, Georgia, serif";
const SANS = "DejaVu Sans, Verdana, Arial, sans-serif";

export interface CapitalTermsInput {
	displayName: string;
	daysRunning: number | null;
	asOfIso: string;
	feeSchedule: Array<{ label: string; feeBps: number }>;
	withdrawalPerformanceFeeEnabled: boolean;
	withdrawalPerformanceFeeBps: number;
	withdrawalExitFeeBps: number;
}

function formatBps(bps: number): string {
	return `${Number.parseFloat((bps / 100).toFixed(2))}%`;
}

function formatStamp(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return "now";
	return `${date
		.toLocaleString("en-US", {
			timeZone: "UTC",
			year: "numeric",
			month: "short",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
		})
		.replace(",", "")} UTC`;
}

function wrapText(text: string, maxChars: number): string[] {
	const words = text.split(/\s+/).filter(Boolean);
	const lines: string[] = [];
	let current = "";
	for (const word of words) {
		if (!current) {
			current = word;
		} else if (`${current} ${word}`.length <= maxChars) {
			current = `${current} ${word}`;
		} else {
			lines.push(current);
			current = word;
		}
	}
	if (current) lines.push(current);
	return lines;
}

/** The agreed stacked Blasted / Stocks. wordmark, sized for the terms header. */
function termsWordmarkMarkup(displayName: string, top: number): string {
	const name = displayName.trim() || "Blasted Stocks";
	const lastSpace = name.lastIndexOf(" ");
	const style = `font-family="${SERIF}" font-size="34" font-weight="400" letter-spacing="-1.2"`;
	if (lastSpace === -1) {
		return `<text x="${PAD}" y="${top + 40}" fill="${COLORS.text}" ${style}>${escapeXml(name)}<tspan fill="${COLORS.gold}">.</tspan></text>`;
	}
	const lead = name.slice(0, lastSpace);
	const tail = name.slice(lastSpace + 1);
	return `<text x="${PAD}" y="${top + 30}" fill="${COLORS.text}" ${style}>${escapeXml(lead)}</text>
	<text x="${PAD}" y="${top + 66}" fill="${COLORS.primary}" ${style}>${escapeXml(tail)}<tspan fill="${COLORS.gold}">.</tspan></text>`;
}

export function renderCapitalTermsSvg(input: CapitalTermsInput): string {
	const now = new Date(input.asOfIso);
	const entryOpen = isCapitalEntryOpen(now);
	const minDeposit = Number(CAPITAL_MIN_INITIAL_DEPOSIT).toLocaleString(
		"en-US",
	);
	const cadenceFees = input.feeSchedule
		.map((fee) => `${fee.label.toLowerCase()} ${formatBps(fee.feeBps)}`)
		.join(" / ");
	const withdrawalFee = input.withdrawalPerformanceFeeEnabled
		? `${formatBps(input.withdrawalPerformanceFeeBps)} of profit`
		: "none";
	const exitFee =
		input.withdrawalExitFeeBps > 0
			? `${formatBps(input.withdrawalExitFeeBps)} of gross`
			: "none";

	const parts: string[] = [];
	let y = PAD;

	const text = (
		line: string,
		options: {
			x?: number;
			size?: number;
			lineHeight?: number;
			fill?: string;
			weight?: number;
			serif?: boolean;
			letterSpacing?: number;
		} = {},
	) => {
		y += options.lineHeight ?? Math.round((options.size ?? 16) * 1.42);
		parts.push(
			`<text x="${options.x ?? PAD}" y="${y}" fill="${options.fill ?? COLORS.text}" font-size="${options.size ?? 16}" font-weight="${options.weight ?? 400}" font-family="${options.serif ? SERIF : SANS}"${options.letterSpacing ? ` letter-spacing="${options.letterSpacing}"` : ""}>${escapeXml(line)}</text>`,
		);
	};

	const paragraph = (value: string, x = PAD, size = 16, maxChars = 112) => {
		for (const line of wrapText(value, maxChars)) {
			text(line, { x, size });
		}
	};

	const bullet = (value: string) => {
		const lines = wrapText(value, 104);
		lines.forEach((line, index) => {
			y += 23;
			if (index === 0) {
				parts.push(
					`<text x="${PAD}" y="${y}" fill="${COLORS.primary}" font-size="16" font-weight="700">•</text>`,
				);
			}
			parts.push(
				`<text x="${PAD + 22}" y="${y}" fill="${COLORS.text}" font-size="16">${escapeXml(line)}</text>`,
			);
		});
		y += 7;
	};

	const sectionHeading = (title: string) => {
		y += 38;
		parts.push(
			`<text x="${PAD}" y="${y}" fill="${COLORS.text}" font-family="${SERIF}" font-size="30" font-weight="400" letter-spacing="-0.8">${escapeXml(title)}</text>`,
		);
		y += 10;
	};

	// Header
	parts.push(termsWordmarkMarkup(input.displayName, y));
	parts.push(
		`<text x="${WIDTH - PAD}" y="${y + 30}" fill="${COLORS.muted}" font-size="12" text-anchor="end">as of ${escapeXml(formatStamp(input.asOfIso))}</text>`,
	);
	if (input.daysRunning !== null) {
		parts.push(
			`<text x="${WIDTH - PAD}" y="${y + 50}" fill="${COLORS.muted}" font-size="12" text-anchor="end">${input.daysRunning}-day live record</text>`,
		);
	}
	y += 80;
	parts.push(
		`<line x1="${PAD}" y1="${y}" x2="${WIDTH - PAD}" y2="${y}" stroke="${COLORS.border}"/>`,
	);

	y += 62;
	parts.push(
		`<text x="${PAD}" y="${y}" fill="${COLORS.primary}" font-size="12" font-weight="700" letter-spacing="1.8">THE FUND · RISKS &amp; TERMS</text>`,
	);
	y += 14;
	parts.push(
		`<text x="${PAD}" y="${y + 54}" fill="${COLORS.text}" font-family="${SERIF}" font-size="64" font-weight="400" letter-spacing="-2">Risks &amp; Terms</text>`,
	);
	y += 88;
	text("A managed Torn City stock fund.", {
		size: 19,
		fill: COLORS.muted,
		lineHeight: 28,
	});

	// Entry banner
	y += 22;
	const entryText = entryOpen
		? "New investor entry is open."
		: `NEW INVESTOR ENTRY OPENS ${CAPITAL_ENTRY_OPENS_AT_LABEL.toUpperCase()}`;
	const entryLines = wrapText(entryText, 100);
	const entryHeight = entryLines.length * 24 + 24;
	parts.push(
		`<rect x="${PAD}" y="${y}" width="${CONTENT_WIDTH}" height="${entryHeight}" rx="12" fill="${COLORS.primary}" fill-opacity="0.07" stroke="${COLORS.primary}" stroke-opacity="0.35"/>`,
	);
	entryLines.forEach((line, index) => {
		parts.push(
			`<text x="${PAD + 22}" y="${y + 30 + index * 24}" fill="${COLORS.primary}" font-size="15" font-weight="700" letter-spacing="0.4">${escapeXml(line)}</text>`,
		);
	});
	y += entryHeight + 4;

	// Short version
	sectionHeading("The short version");
	paragraph(
		"This is a game fund, not a real-world financial product or financial advice. Trading can lose money, returns are not guaranteed, and past performance is not a promise. Only invest money you can afford to lose.",
	);

	// Fees and operation
	sectionHeading("Fees & rules");
	bullet(
		`New investor first deposit: at least $${minDeposit}. Once you have a lot, later deposits can be any positive amount.`,
	);
	bullet(
		`Scheduled payout fee: ${cadenceFees} of profit, depending on your chosen cadence. Withdrawal fee: ${withdrawalFee}. Exit fee: ${exitFee}.`,
	);
	bullet(
		"Fees apply only to a positive profit portion and are waived on a loss. Scheduled payouts use your lot's cadence rate; withdrawals use the flat rate above.",
	);
	bullet(
		"Deposits and withdrawals issue or redeem units at the current unit price (NAV per unit), so flows do not change the unit price.",
	);
	bullet(
		`Withdrawal quotes are locked for ${CAPITAL_WITHDRAWAL_QUOTE_TTL_MINUTES} minutes and the request uses those exact values. A request cannot exceed the lot's available value.`,
	);
	bullet(
		"Cash payouts and withdrawal nets are rounded down to whole dollars; the sub-dollar remainder stays in your lot.",
	);
	bullet(
		"If the fund is short of cash, a withdrawal may be queued while positions are sold; payment can take time or arrive in parts.",
	);
	bullet(
		"Payout cadences settle daily at 00:00 UTC, weekly on Monday 00:00 UTC, and monthly on the 1st at 00:00 UTC. A period must accrue at least half a cadence before it can settle.",
	);
	bullet(
		"Public disclosure is rates-only: percentages, fees and closed trades after a delay. Private cash amounts, open positions and trade sizes are not published.",
	);

	// Risks
	sectionHeading("Risks");
	bullet(
		"You can lose money. Stock prices can fall sharply, gap or become hard to sell; a stop does not guarantee an exit price.",
	);
	bullet(
		"Strategy risk. Backtests and the short live record are not predictions. Annualised figures such as CAGR can look large over a short history and are not a forecast.",
	);
	bullet(
		"Liquidity risk. Withdrawals can be delayed, queued or paid in parts while the fund raises cash, possibly at a loss.",
	);
	bullet(
		"Operator risk. You rely on the operator to trade, keep records and process requests. The ledger is not independently audited. Anyone with access to your Discord account may manage your position.",
	);
	bullet(
		"Operational risk. Torn, Discord, the website or alerts can be interrupted by outages, bugs or data errors.",
	);
	bullet(
		"Fees reduce returns. The current schedule is shown above and in your withdrawal quote.",
	);
	bullet(
		"Game risk. Changes to Torn City, account restrictions or lost access can affect your position.",
	);

	// Footer
	y += 26;
	parts.push(
		`<line x1="${PAD}" y1="${y}" x2="${WIDTH - PAD}" y2="${y}" stroke="${COLORS.border}"/>`,
	);
	y += 28;
	parts.push(
		`<text x="${PAD}" y="${y}" fill="${COLORS.muted}" font-size="12">Generated from the live fund configuration on ${escapeXml(formatStamp(input.asOfIso))}. Latest version and current fee schedule: https://stocks.blasted-labs.tech/terms.png</text>`,
	);
	y += 24;
	parts.push(
		`<text x="${PAD}" y="${y}" fill="${COLORS.muted}" font-size="12">Fund page: https://stocks.blasted-labs.tech · Past performance is not a promise.</text>`,
	);

	const height = Math.ceil(y + PAD);
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" font-family="${SANS}" role="img" aria-label="Blasted Stocks risks and terms">
	<rect width="${WIDTH}" height="${height}" rx="24" fill="${COLORS.background}"/>
	<rect x="1" y="1" width="${WIDTH - 2}" height="${height - 2}" rx="23" fill="none" stroke="${COLORS.border}"/>
${parts.join("\n")}
</svg>`;
}

/** Builds the terms image from the live config so the published figures cannot drift. */
export async function renderPublicTermsSvg(now = new Date()): Promise<string> {
	const [config, { summary }] = await Promise.all([
		getCapitalConfig("live"),
		getCapitalSummary("live"),
	]);
	return renderCapitalTermsSvg({
		displayName: summary.displayName,
		daysRunning: summary.daysRunning,
		asOfIso: now.toISOString(),
		feeSchedule: [
			{ label: "Daily", feeBps: config.feeRateDailyBps },
			{ label: "Weekly", feeBps: config.feeRateWeeklyBps },
			{ label: "Monthly", feeBps: config.feeRateMonthlyBps },
		],
		withdrawalPerformanceFeeEnabled: config.withdrawalPerformanceFeeEnabled,
		withdrawalPerformanceFeeBps: config.withdrawalPerformanceFeeBps,
		withdrawalExitFeeBps: config.withdrawalExitFeeBps,
	});
}

const TERMS_MEMO_MS = 30_000;
let termsMemo: { at: number; svg: string } | null = null;

/** Short in-process memo for the unauthenticated terms image routes. */
export async function renderPublicTermsSvgCached(
	now = new Date(),
): Promise<string> {
	if (termsMemo && Date.now() - termsMemo.at < TERMS_MEMO_MS) {
		return termsMemo.svg;
	}
	const svg = await renderPublicTermsSvg(now);
	termsMemo = { at: Date.now(), svg };
	return svg;
}

/**
 * Rasterizes the terms SVG at 3000px wide for forums and Discord. Same raster
 * options as the stats card so the two share a sharp cream/ink look.
 */
export function rasterizeTermsPng(svg: string): Uint8Array<ArrayBuffer> {
	const png = new Resvg(svg, {
		fitTo: { mode: "width", value: 3000 },
		shapeRendering: 2,
		textRendering: 1,
		imageRendering: 0,
		font: { defaultFontFamily: "DejaVu Sans" },
	})
		.render()
		.asPng();
	return new Uint8Array(png);
}

export const CAPITAL_TERMS_CACHE_CONTROL =
	"public, no-cache, max-age=0, must-revalidate";

export function capitalTermsEtag(svg: string): string {
	return `"${Bun.hash(svg).toString(16)}"`;
}
