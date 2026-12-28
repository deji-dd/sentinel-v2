import {
	and,
	capitalFills,
	capitalInvestments,
	capitalNavSnapshots,
	db,
	desc,
	eq,
	getCapitalConfig,
	getCapitalState,
	getWorkerState,
	gte,
	lt,
	readCapitalDepositAt,
	sql,
	tornStocks,
	upsertWorkerState,
	WORKER_STATE_IDS,
} from "@sentinel/database";
import { enqueueBotEvent } from "@sentinel/queue";
import type {
	CapitalAlertChartContext,
	CapitalAlertField,
	CapitalAlertPayload,
	CapitalBook,
} from "@sentinel/schemas";
import {
	cagrFromParPct,
	capitalDayKey,
	capitalDaysBetween,
	capitalDayStart,
	computeNav,
	DAY_MS,
	daysBetween,
	floorToUtcBucket,
	formatMoney,
	formatNavPerUnit,
	formatUnits,
	formatUsdWithCommas,
	Logger,
	moneyFromPriceShares,
	moneyToNumber,
	navReturnFromParPct,
	parseMoney,
} from "@sentinel/utils";

import {
	buildCapitalMonthlyReport,
	type MonthlyClosedTerm,
	type MonthlyDailyPoint,
	monthlyReportWindow,
} from "./monthly-report";
import {
	runCapitalInvestorDigests,
	runCapitalPersonalAlertsCycle,
} from "./personal-alerts";

const logger = new Logger("Worker", "StockAlerts");

const DESK_URL = "https://stocks.blasted-labs.tech/desk";
const PAPER_DESK_URL = "https://stocks.blasted-labs.tech/desk/paper";

/**
 * Thresholds are code-level policy (like the rest of the capital risk rules),
 * so changing one is a deliberate edit rather than a dashboard tweak.
 *
 * Calibrated against the production unit-price series: moves are typically a
 * few hundredths of a percent an hour and around a tenth of a percent a day.
 * Percent-level thresholds could never fire on that series, which left the
 * whole insight stream permanently silent. A ±0.09% hour or ±0.2% day is an
 * uncommon, meaningful move rather than noise. The edge gate below keeps a
 * sustained condition to one alert; cooldowns are only the backstop.
 */
const THRESHOLDS = {
	navMove1hPct: 0.09,
	navMove1dPct: 0.2,
	/**
	 * An edge alert re-arms only once the condition falls to this fraction of
	 * its trigger, so a book parked around a threshold cannot fire again on
	 * every sub-cent oscillation.
	 */
	edgeResetFraction: 0.5,
	returnMilestonesUp: [1, 2, 5, 10],
	returnMilestonesDown: [-1, -2, -5],
	drawdownMilestones: [0.5, 1, 2],
	/** Deployed share of NAV below this is idle cash. */
	idleCashPct: 50,
	/**
	 * A deposit pauses entries for a minute, then the engine needs a cycle to
	 * recommend new names. Do not call the cash "idle" during that settling
	 * window: the alert would fire on a transient, not a stuck book, and its
	 * six-hour cooldown would hide the eventual real condition.
	 */
	idleCashDepositGraceMs: 10 * 60_000,
	/** One position above this share of NAV is a concentration risk. */
	concentrationPct: 45,
} as const;

const COOLDOWNS = {
	newExtreme: 30 * 60_000,
	navMove: 60 * 60_000,
	milestone: 60 * 60_000,
	drawdown: 60 * 60_000,
	exposure: 6 * 60 * 60_000,
} as const;

const MINUTE_HISTORY_DAYS = 7;

const DIGEST_COOLDOWN_MS = 24 * 60 * 60_000;
const FIRED_AT_DETAILS_KEY = "firedAt";
const WAS_TRUE_DETAILS_KEY = "wasTrue";
let lastMinutePruneAt = 0;

interface AlertState {
	firedAt: Map<string, number>;
	/** Last known truth of each edge-gated condition, keyed the same way. */
	wasTrue: Map<string, boolean>;
}

export interface EdgeDecision {
	fire: boolean;
	wasTrue: boolean;
	firedAt: number | undefined;
}

/**
 * Rising-edge gate with hysteresis and a cooldown backstop.
 *
 * The first evaluation only seeds the condition's state, so a book that is
 * already above a threshold on deploy does not emit on boot. After that an
 * alert needs a genuine transition from false to true; `reset` decides when
 * the condition may re-arm, and is deliberately stricter than `holds` so a
 * value flickering around the trigger does not re-arm on every minute. The
 * cooldown then caps how often a genuine oscillation can produce alerts.
 */
export function decideEdgeAlert(params: {
	previous: boolean | undefined;
	holds: boolean;
	reset: boolean;
	firedAt: number | undefined;
	now: number;
	cooldownMs: number;
}): EdgeDecision {
	const { previous, holds, reset, firedAt, now, cooldownMs } = params;
	if (previous === undefined) {
		return { fire: false, wasTrue: holds, firedAt };
	}
	if (!holds) {
		return {
			fire: false,
			wasTrue: reset ? false : previous,
			firedAt,
		};
	}
	if (previous) return { fire: false, wasTrue: true, firedAt };
	if (firedAt !== undefined && now - firedAt < cooldownMs) {
		return { fire: false, wasTrue: true, firedAt };
	}
	return { fire: true, wasTrue: true, firedAt: now };
}

/**
 * Alert state lives in `worker_state`, not in memory. A restart used to clear
 * the cooldown map, so the next cycle replayed the daily digest and whatever
 * trend streak happened to be in the hourly history — the "alert on every
 * boot" behaviour. Persisting both the timestamps and the edge memory keeps a
 * throttled alert throttled across deploys without a dedicated table.
 */
let alertState: AlertState | null = null;

async function loadAlertState(): Promise<AlertState> {
	if (alertState) return alertState;
	const state: AlertState = { firedAt: new Map(), wasTrue: new Map() };
	try {
		const row = await getWorkerState(WORKER_STATE_IDS.capitalAlerts);
		const details = row?.details;
		const timestamps = details?.[FIRED_AT_DETAILS_KEY];
		if (
			timestamps &&
			typeof timestamps === "object" &&
			!Array.isArray(timestamps)
		) {
			for (const [key, value] of Object.entries(timestamps)) {
				if (typeof value === "number" && Number.isFinite(value)) {
					state.firedAt.set(key, value);
				}
			}
		}
		const conditions = details?.[WAS_TRUE_DETAILS_KEY];
		if (
			conditions &&
			typeof conditions === "object" &&
			!Array.isArray(conditions)
		) {
			for (const [key, value] of Object.entries(conditions)) {
				if (typeof value === "boolean") state.wasTrue.set(key, value);
			}
		}
	} catch (error) {
		logger.warn(
			`Could not load capital alert state: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	alertState = state;
	return state;
}

async function persistAlertState(
	state: AlertState,
	now: number,
): Promise<void> {
	try {
		await upsertWorkerState({
			workerId: WORKER_STATE_IDS.capitalAlerts,
			details: {
				[FIRED_AT_DETAILS_KEY]: Object.fromEntries(state.firedAt),
				[WAS_TRUE_DETAILS_KEY]: Object.fromEntries(state.wasTrue),
			},
			lastRunAt: new Date(now),
		});
	} catch (error) {
		logger.warn(
			`Could not persist capital alert state: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function shouldFire(key: string, cooldownMs: number): Promise<boolean> {
	const state = await loadAlertState();
	const now = Date.now();
	if (now - (state.firedAt.get(key) ?? 0) < cooldownMs) return false;
	state.firedAt.set(key, now);
	await persistAlertState(state, now);
	return true;
}

/** Applies {@link decideEdgeAlert} to the persisted state for one alert key. */
async function shouldFireEdge(
	key: string,
	holds: boolean,
	reset: boolean,
	cooldownMs: number,
): Promise<boolean> {
	const state = await loadAlertState();
	const now = Date.now();
	const previous = state.wasTrue.get(key);
	const previousFiredAt = state.firedAt.get(key);
	const decision = decideEdgeAlert({
		previous,
		holds,
		reset,
		firedAt: previousFiredAt,
		now,
		cooldownMs,
	});
	const changed =
		decision.wasTrue !== previous || decision.firedAt !== previousFiredAt;
	if (decision.wasTrue !== previous) state.wasTrue.set(key, decision.wasTrue);
	if (decision.firedAt !== undefined && decision.firedAt !== previousFiredAt) {
		state.firedAt.set(key, decision.firedAt);
	}
	if (changed) await persistAlertState(state, now);
	return decision.fire;
}

function broadcast(payload: CapitalAlertPayload): void {
	void enqueueBotEvent("capital_alert", payload).catch((err) =>
		logger.warn("Could not enqueue capital alert:", err),
	);
}

function insight(
	book: CapitalBook,
	title: string,
	body: string,
	fields: CapitalAlertField[],
	chart?: CapitalAlertChartContext,
): void {
	broadcast({
		kind: "insight",
		book,
		// Paper insights carry the same TEST marker as paper risk alerts so two
		// books' messages are never confused in the DM stream.
		title: book === "paper" ? `TEST ${title}` : title,
		body,
		fields,
		link: book === "paper" ? PAPER_DESK_URL : DESK_URL,
		chart,
	});
}

interface HistoryRow {
	capturedAt: Date;
	navPerUnit: string;
}

async function loadHistory(
	book: CapitalBook,
	granularity: "minute" | "hourly" | "daily",
	since: Date,
	before: Date,
): Promise<HistoryRow[]> {
	return db
		.select({
			capturedAt: capitalNavSnapshots.capturedAt,
			navPerUnit: capitalNavSnapshots.navPerUnit,
		})
		.from(capitalNavSnapshots)
		.where(
			and(
				eq(capitalNavSnapshots.book, book),
				eq(capitalNavSnapshots.granularity, granularity),
				gte(capitalNavSnapshots.capturedAt, since),
				lt(capitalNavSnapshots.capturedAt, before),
			),
		)
		.orderBy(capitalNavSnapshots.capturedAt);
}

/** Last row at or before `target`, assuming ascending order. */
function navSampleAt(rows: HistoryRow[], target: Date): HistoryRow | null {
	let found: HistoryRow | null = null;
	for (const row of rows) {
		if (row.capturedAt > target) break;
		found = row;
	}
	return found;
}

function navAt(rows: HistoryRow[], target: Date): string | null {
	return navSampleAt(rows, target)?.navPerUnit ?? null;
}

/**
 * Builds the unit-price series an insight alert hands to the bot for drawing.
 * The current mark is appended so the event is visible at the right-hand edge,
 * and the event time is passed through for a marker on the line.
 */
async function buildChart(
	book: CapitalBook,
	now: Date,
	currentNav: bigint,
	options: {
		granularity: "minute" | "hourly" | "daily";
		days: number;
		title: string;
		subtitle?: string;
		reference?: { value: bigint; label: string } | null;
		/** Timestamp of a historical reference sample, for a marker dot. */
		referenceAtIso?: string | null;
	},
): Promise<CapitalAlertChartContext> {
	let rows: HistoryRow[] = [];
	try {
		rows = await loadHistory(
			book,
			options.granularity,
			new Date(now.getTime() - options.days * 86_400_000),
			now,
		);
	} catch (error) {
		logger.warn(
			`Could not load chart history for ${book}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const points = rows.map((row) => ({
		capturedAtIso: row.capturedAt.toISOString(),
		navPerUnit: moneyToNumber(parseMoney(row.navPerUnit)),
	}));
	const last = points[points.length - 1];
	if (!last || now.getTime() - Date.parse(last.capturedAtIso) > 60_000) {
		points.push({
			capturedAtIso: now.toISOString(),
			navPerUnit: moneyToNumber(currentNav),
		});
	}
	return {
		title: options.title,
		subtitle: options.subtitle,
		points,
		eventAtIso: now.toISOString(),
		reference: options.reference
			? {
					value: moneyToNumber(options.reference.value),
					label: options.reference.label,
				}
			: null,
		referenceAtIso: options.referenceAtIso ?? null,
	};
}

function pctChange(current: bigint, previous: bigint): number | null {
	if (previous <= 0n) return null;
	return (
		((moneyToNumber(current) - moneyToNumber(previous)) /
			moneyToNumber(previous)) *
		100
	);
}

function signedPct(value: number): string {
	return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

type CapitalNavResult = {
	nav: ReturnType<typeof computeNav>;
	positions: Awaited<ReturnType<typeof getCapitalState>>["positions"];
};

/** Current unit price and positions, shared by the insight cycle and digest. */
async function readCurrentNav(book: CapitalBook): Promise<CapitalNavResult> {
	const state = await getCapitalState(book);
	return {
		nav: computeNav({
			cash: state.cash,
			units: state.units,
			positions: state.positions.map((position) => ({
				shares: position.shares,
				price: position.price,
			})),
		}),
		positions: state.positions,
	};
}

/** Persist the current mark at minute granularity; return it for evaluation. */
async function recordMinuteSnapshot(
	book: CapitalBook,
	now: Date,
	bucket: Date,
): Promise<CapitalNavResult> {
	const { nav, positions } = await readCurrentNav(book);
	const [previous] = await db
		.select({ navPerUnit: capitalNavSnapshots.navPerUnit })
		.from(capitalNavSnapshots)
		.where(
			and(
				eq(capitalNavSnapshots.book, book),
				eq(capitalNavSnapshots.granularity, "minute"),
				lt(capitalNavSnapshots.capturedAt, bucket),
			),
		)
		.orderBy(desc(capitalNavSnapshots.capturedAt))
		.limit(1);
	const [carry] = await db
		.select()
		.from(capitalNavSnapshots)
		.where(
			and(
				eq(capitalNavSnapshots.book, book),
				eq(capitalNavSnapshots.granularity, "hourly"),
			),
		)
		.orderBy(desc(capitalNavSnapshots.capturedAt))
		.limit(1);
	const returnPct = previous
		? (pctChange(nav.navPerUnit, parseMoney(previous.navPerUnit)) ?? 0)
		: 0;

	const values = {
		book,
		capturedAt: bucket,
		granularity: "minute",
		cash: formatMoney(nav.cash),
		positionsValue: formatMoney(nav.positionsValue),
		totalValue: formatMoney(nav.totalValue),
		unitsOutstanding: formatUnits(nav.units),
		navPerUnit: formatMoney(nav.navPerUnit),
		investedCapital: carry?.investedCapital ?? "0",
		cumulativePayouts: carry?.cumulativePayouts ?? "0",
		cumulativeFees: carry?.cumulativeFees ?? "0",
		investorCount: carry?.investorCount ?? 0,
		returnPct,
	};
	await db
		.insert(capitalNavSnapshots)
		.values(values)
		.onConflictDoUpdate({
			target: [
				capitalNavSnapshots.book,
				capitalNavSnapshots.granularity,
				capitalNavSnapshots.capturedAt,
			],
			set: {
				cash: values.cash,
				positionsValue: values.positionsValue,
				totalValue: values.totalValue,
				unitsOutstanding: values.unitsOutstanding,
				navPerUnit: values.navPerUnit,
				returnPct: values.returnPct,
			},
		});
	return { nav, positions };
}

async function evaluateBook(book: CapitalBook, now: Date): Promise<void> {
	const bucket = floorToUtcBucket(now, 1);
	const { nav, positions } = await recordMinuteSnapshot(book, now, bucket);

	// History is loaded strictly before the current bucket so the current mark
	// is never compared with itself when detecting a new high or low.
	const [minutes, hourlies, extremes] = await Promise.all([
		loadHistory(
			book,
			"minute",
			new Date(now.getTime() - 2 * 60 * 60_000),
			bucket,
		),
		loadHistory(
			book,
			"hourly",
			new Date(now.getTime() - 26 * 60 * 60_000),
			bucket,
		),
		db
			.select({
				high: sql<string | null>`MAX(${capitalNavSnapshots.navPerUnit})`,
				low: sql<string | null>`MIN(${capitalNavSnapshots.navPerUnit})`,
			})
			.from(capitalNavSnapshots)
			.where(
				and(
					eq(capitalNavSnapshots.book, book),
					lt(capitalNavSnapshots.capturedAt, bucket),
				),
			),
	]);
	const label = formatNavPerUnit(nav.navPerUnit);

	// New unit-price high / low -------------------------------------------------
	// A strictly new all-time extreme is already a rare, meaningful event, so it
	// alerts on its own: the old 0.02% gate compared each mark with the previous
	// minute's, which a slowly trending price never clears even while it keeps
	// setting records. The 30-minute cooldown is the only throttle needed.
	const high = extremes[0]?.high ? parseMoney(extremes[0].high) : null;
	const low = extremes[0]?.low ? parseMoney(extremes[0].low) : null;
	const newHigh = high !== null && nav.navPerUnit > high;
	const newLow = low !== null && nav.navPerUnit < low;
	if (
		newHigh &&
		(await shouldFire(`${book}:extreme:high`, COOLDOWNS.newExtreme))
	) {
		insight(
			book,
			"New unit price high",
			`Unit price set a new all-time high at $${label}.`,
			[
				{ name: "Unit price", value: `$${label}`, inline: true },
				{
					name: "Previous high",
					value: `$${formatNavPerUnit(high!)}`,
					inline: true,
				},
			],
			await buildChart(book, now, nav.navPerUnit, {
				granularity: "hourly",
				days: 7,
				title: `${book === "paper" ? "TEST — " : ""}Unit price — new high`,
				subtitle: `New all-time high $${label}`,
			}),
		);
	}
	if (
		newLow &&
		(await shouldFire(`${book}:extreme:low`, COOLDOWNS.newExtreme))
	) {
		insight(
			book,
			"New unit price low",
			`Unit price set a new all-time low at $${label}.`,
			[
				{ name: "Unit price", value: `$${label}`, inline: true },
				{
					name: "Previous low",
					value: `$${formatNavPerUnit(low!)}`,
					inline: true,
				},
			],
			await buildChart(book, now, nav.navPerUnit, {
				granularity: "hourly",
				days: 7,
				title: `${book === "paper" ? "TEST — " : ""}Unit price — new low`,
				subtitle: `New all-time low $${label}`,
				reference: { value: low!, label: "Previous low" },
			}),
		);
	}

	// 1h / 1d moves -------------------------------------------------------------
	const oneHourAgo = new Date(now.getTime() - 60 * 60_000);
	const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
	const moves: Array<{
		window: string;
		sample: HistoryRow | null;
		threshold: number;
	}> = [
		{
			window: "1h",
			sample:
				navSampleAt(minutes, oneHourAgo) ?? navSampleAt(hourlies, oneHourAgo),
			threshold: THRESHOLDS.navMove1hPct,
		},
		{
			window: "1d",
			sample: navSampleAt(hourlies, oneDayAgo),
			threshold: THRESHOLDS.navMove1dPct,
		},
	];
	for (const move of moves) {
		if (!move.sample) continue;
		const change = pctChange(
			nav.navPerUnit,
			parseMoney(move.sample.navPerUnit),
		);
		if (change === null) continue;
		const resetLevel = move.threshold * THRESHOLDS.edgeResetFraction;
		for (const direction of ["up", "down"] as const) {
			const holds =
				direction === "up"
					? change >= move.threshold
					: change <= -move.threshold;
			const reset =
				direction === "up" ? change <= resetLevel : change >= -resetLevel;
			if (
				!(await shouldFireEdge(
					`${book}:move:${move.window}:${direction}`,
					holds,
					reset,
					COOLDOWNS.navMove,
				))
			)
				continue;
			insight(
				book,
				`Unit price ${direction} over ${move.window}`,
				`Unit price is ${signedPct(change)} over the past ${move.window}.`,
				[
					{ name: "Now", value: `$${label}`, inline: true },
					{
						name: `${move.window} ago`,
						value: `$${formatNavPerUnit(parseMoney(move.sample.navPerUnit))}`,
						inline: true,
					},
					{ name: "Change", value: signedPct(change), inline: true },
				],
				await buildChart(book, now, nav.navPerUnit, {
					granularity: move.window === "1h" ? "minute" : "hourly",
					days: move.window === "1h" ? 0.25 : 2,
					title: `${book === "paper" ? "TEST — " : ""}Unit price — ${move.window} ${direction}`,
					subtitle: `${signedPct(change)} over ${move.window}`,
					reference: {
						value: parseMoney(move.sample.navPerUnit),
						label: `${move.window} ago`,
					},
					referenceAtIso: move.sample.capturedAt.toISOString(),
				}),
			);
		}
	}

	// Return milestones ---------------------------------------------------------
	const currentReturn = navReturnFromParPct(nav.navPerUnit);
	if (currentReturn !== null) {
		const milestones = [
			...THRESHOLDS.returnMilestonesUp.map((level) => ({
				level,
				direction: "up" as const,
			})),
			...THRESHOLDS.returnMilestonesDown.map((level) => ({
				level,
				direction: "down" as const,
			})),
		];
		for (const milestone of milestones) {
			const resetLevel = milestone.level * THRESHOLDS.edgeResetFraction;
			const holds =
				milestone.direction === "up"
					? currentReturn >= milestone.level
					: currentReturn <= milestone.level;
			const reset =
				milestone.direction === "up"
					? currentReturn <= resetLevel
					: currentReturn >= resetLevel;
			if (
				!(await shouldFireEdge(
					`${book}:milestone:${milestone.level}`,
					holds,
					reset,
					COOLDOWNS.milestone,
				))
			)
				continue;
			insight(
				book,
				`Return ${milestone.direction === "up" ? "reached" : "fell to"} ${milestone.level}%`,
				`Since-inception return ${milestone.direction === "up" ? "crossed above" : "crossed below"} ${milestone.level}%.`,
				[
					{
						name: "Since inception",
						value: signedPct(currentReturn),
						inline: true,
					},
					{ name: "Unit price", value: `$${label}`, inline: true },
				],
				await buildChart(book, now, nav.navPerUnit, {
					granularity: "daily",
					days: 90,
					title: `${book === "paper" ? "TEST — " : ""}Unit price — ${milestone.level}% return`,
					subtitle: `Since inception ${signedPct(currentReturn)}`,
					reference: { value: parseMoney("1"), label: "Par $1.00" },
				}),
			);
		}
	}

	// Drawdown from peak --------------------------------------------------------
	if (high !== null) {
		const currentDrawdown = pctChange(nav.navPerUnit, high);
		if (currentDrawdown !== null) {
			for (const level of THRESHOLDS.drawdownMilestones) {
				const resetLevel = level * THRESHOLDS.edgeResetFraction;
				if (
					!(await shouldFireEdge(
						`${book}:drawdown:${level}`,
						currentDrawdown <= -level,
						currentDrawdown >= -resetLevel,
						COOLDOWNS.drawdown,
					))
				)
					continue;
				insight(
					book,
					`Unit price drawdown ${level}%`,
					`Unit price is ${level}% below its all-time high of $${formatNavPerUnit(high)}.`,
					[
						{
							name: "From peak",
							value: signedPct(currentDrawdown),
							inline: true,
						},
						{ name: "Unit price", value: `$${label}`, inline: true },
					],
					await buildChart(book, now, nav.navPerUnit, {
						granularity: "hourly",
						days: 7,
						title: `${book === "paper" ? "TEST — " : ""}Unit price — ${level}% drawdown`,
						subtitle: `Below all-time high $${formatNavPerUnit(high)}`,
						reference: { value: high, label: "Peak" },
					}),
				);
			}
		}
	}

	// Idle cash and concentration ----------------------------------------------
	const totalValue = moneyToNumber(nav.totalValue);
	if (totalValue > 0) {
		const cash = moneyToNumber(nav.cash);
		const deployedPct = ((totalValue - cash) / totalValue) * 100;
		const lastDepositAt = await readCapitalDepositAt(book);
		const sinceDepositMs = lastDepositAt
			? now.getTime() - lastDepositAt.getTime()
			: Number.POSITIVE_INFINITY;
		const depositSettling =
			sinceDepositMs >= 0 && sinceDepositMs < THRESHOLDS.idleCashDepositGraceMs;
		if (
			!depositSettling &&
			deployedPct < THRESHOLDS.idleCashPct &&
			(await shouldFire(`${book}:exposure:idle`, COOLDOWNS.exposure))
		) {
			insight(
				book,
				"Idle cash",
				`Only ${deployedPct.toFixed(1)}% of the book is deployed; ${(100 - deployedPct).toFixed(1)}% sits in cash.`,
				[
					{
						name: "Deployed",
						value: `${deployedPct.toFixed(1)}%`,
						inline: true,
					},
					{ name: "Cash", value: formatUsdWithCommas(nav.cash), inline: true },
				],
			);
		}
		const valued = positions
			.map((position) => ({
				stockId: position.stockId,
				value: moneyToNumber(
					moneyFromPriceShares(position.price, position.shares),
				),
			}))
			.sort((a, b) => b.value - a.value);
		if (valued[0]) {
			const weightPct = (valued[0].value / totalValue) * 100;
			if (
				weightPct > THRESHOLDS.concentrationPct &&
				(await shouldFire(`${book}:exposure:concentration`, COOLDOWNS.exposure))
			) {
				insight(
					book,
					"Position concentration",
					`The largest position is ${weightPct.toFixed(1)}% of the book (above ${THRESHOLDS.concentrationPct}%).`,
					[
						{
							name: "Largest weight",
							value: `${weightPct.toFixed(1)}%`,
							inline: true,
						},
						{
							name: "Positions",
							value: String(positions.filter((p) => p.shares > 0).length),
							inline: true,
						},
					],
				);
			}
		}
	}
}

/**
 * One book's daily digest. Runs from its own 07:00 UTC cron worker, not from
 * the per-minute insight cycle, and uses a persisted 24h cooldown so a boot
 * or manual trigger cannot send a second digest for the same day.
 */
export async function sendDailyDigest(
	book: CapitalBook,
	now: Date,
): Promise<void> {
	// The digest reports the last *complete* accounting day (00:00–00:00 UTC),
	// so the key is the reported day, not the send instant: a manual trigger at
	// 00:30 and the 07:00 cron describe the same window and only one may send.
	// The 24h cooldown is a second guard against a restart replaying it.
	const dayStart = capitalDayStart(now);
	const reportedDay = new Date(dayStart.getTime() - DAY_MS);
	const digestKey = `${book}:digest:${capitalDayKey(reportedDay)}`;
	if (!(await shouldFire(digestKey, DIGEST_COOLDOWN_MS))) return;

	const { nav, positions } = await readCurrentNav(book);
	const [[firstEntry], [invested]] = await Promise.all([
		db
			.select({ at: capitalFills.occurredAt })
			.from(capitalFills)
			.where(and(eq(capitalFills.book, book), eq(capitalFills.side, "buy")))
			.orderBy(capitalFills.occurredAt)
			.limit(1),
		db
			.select({
				principal: sql<string>`COALESCE(SUM(${capitalInvestments.principal}), 0)`,
			})
			.from(capitalInvestments)
			.where(
				and(
					eq(capitalInvestments.book, book),
					eq(capitalInvestments.status, "active"),
				),
			),
	]);
	const days = firstEntry ? capitalDaysBetween(firstEntry.at, now) : null;
	const label = formatNavPerUnit(nav.navPerUnit);
	const inceptionReturn = navReturnFromParPct(nav.navPerUnit);
	// CAGR, not a linear annualization: it is the rate the unit price actually
	// compounded at, and it matches how the backtests quote returns.
	const cagr = days !== null ? cagrFromParPct(nav.navPerUnit, days) : null;

	const hourlies = await loadHistory(
		book,
		"hourly",
		new Date(dayStart.getTime() - 2 * DAY_MS),
		dayStart,
	);
	// The row at exactly 00:00 is upserted all day, so it holds the day's
	// running value, not its opening mark. Step back a millisecond to read the
	// previous day's close on both sides of the window.
	const dayCloseNav = navAt(hourlies, new Date(dayStart.getTime() - 1));
	const priorCloseNav = navAt(hourlies, new Date(reportedDay.getTime() - 1));
	const dayChange =
		dayCloseNav && priorCloseNav
			? pctChange(parseMoney(dayCloseNav), parseMoney(priorCloseNav))
			: null;
	const totalValue = moneyToNumber(nav.totalValue);
	// Consistent with the personal digest: fund value minus active principal,
	// excluding distributions (payouts are not deducted from principal).
	const investedCapital = parseMoney(invested?.principal ?? "0");
	const fields: CapitalAlertField[] = [
		{
			name: "Capital",
			value: formatUsdWithCommas(nav.totalValue),
			inline: true,
		},
		{
			name: "Profit",
			value: formatUsdWithCommas(nav.totalValue - investedCapital),
			inline: true,
		},
		{ name: "Unit price", value: `$${label}`, inline: true },
		{
			name: "Yesterday",
			value: dayChange !== null ? signedPct(dayChange) : "—",
			inline: true,
		},
		{
			name: "Since inception",
			value: inceptionReturn !== null ? signedPct(inceptionReturn) : "—",
			inline: true,
		},
		...(cagr !== null
			? [
					{
						name: "CAGR",
						value: signedPct(cagr),
						inline: true,
					},
				]
			: []),
		{
			name: "Open positions",
			value: String(positions.filter((position) => position.shares > 0).length),
			inline: true,
		},
		{
			name: "Deployed",
			value:
				totalValue > 0
					? `${(((totalValue - moneyToNumber(nav.cash)) / totalValue) * 100).toFixed(1)}%`
					: "—",
			inline: true,
		},
	];
	insight(
		book,
		"Daily book digest",
		book === "paper"
			? "Simulation snapshot — no real funds."
			: "Daily snapshot of the live fund.",
		fields,
		await buildChart(book, now, nav.navPerUnit, {
			granularity: "daily",
			days: 90,
			title: `${book === "paper" ? "TEST — " : ""}Unit price — daily digest`,
			subtitle: `Since inception ${signedPct(inceptionReturn)}`,
			reference: { value: parseMoney("1"), label: "Par $1.00" },
		}),
	);
}

/** A resend needs a new calendar month anyway; this blocks same-month replays. */
const MONTHLY_REPORT_COOLDOWN_MS = 35 * DAY_MS;

/**
 * Replays the fill ledger into completed trade terms, mirroring the API's
 * public closed-position calculation: a term ends when the position's shares
 * reach zero, and its return is realized P/L over the term's total buy cost.
 */
async function loadMonthlyClosedTerms(
	book: CapitalBook,
): Promise<MonthlyClosedTerm[]> {
	const [fills, stocks] = await Promise.all([
		db
			.select({
				id: capitalFills.id,
				stockId: capitalFills.stockId,
				side: capitalFills.side,
				shares: capitalFills.shares,
				notional: capitalFills.notional,
				fees: capitalFills.fees,
				occurredAt: capitalFills.occurredAt,
			})
			.from(capitalFills)
			.where(eq(capitalFills.book, book))
			.orderBy(capitalFills.occurredAt, capitalFills.recordedAt),
		db
			.select({
				id: tornStocks.id,
				name: tornStocks.name,
				acronym: tornStocks.acronym,
			})
			.from(tornStocks),
	]);
	const stockMap = new Map<number, { name: string; acronym: string }>();
	for (const stock of stocks) {
		const id = Number.parseInt(stock.id, 10);
		if (Number.isFinite(id)) {
			stockMap.set(id, { name: stock.name, acronym: stock.acronym });
		}
	}

	const terms: MonthlyClosedTerm[] = [];
	const open = new Map<
		number,
		{
			openedAt: Date;
			shares: number;
			cost: bigint;
			totalBuy: bigint;
			realized: bigint;
		}
	>();
	for (const fill of fills) {
		if (fill.side === "buy") {
			let state = open.get(fill.stockId);
			if (!state || state.shares <= 0) {
				state = {
					openedAt: fill.occurredAt,
					shares: 0,
					cost: 0n,
					totalBuy: 0n,
					realized: 0n,
				};
			}
			const cost = parseMoney(fill.notional) + parseMoney(fill.fees);
			state.shares += fill.shares;
			state.cost += cost;
			state.totalBuy += cost;
			open.set(fill.stockId, state);
			continue;
		}
		const state = open.get(fill.stockId);
		if (!state || state.shares <= 0) continue;
		const sold = Math.min(fill.shares, state.shares);
		const removed =
			sold >= state.shares
				? state.cost
				: (state.cost * BigInt(sold)) / BigInt(state.shares);
		state.realized +=
			parseMoney(fill.notional) - parseMoney(fill.fees) - removed;
		state.shares -= sold;
		state.cost -= removed;
		if (state.shares > 0) {
			open.set(fill.stockId, state);
			continue;
		}
		const stock = stockMap.get(fill.stockId);
		terms.push({
			stockId: fill.stockId,
			acronym: stock?.acronym ?? `#${fill.stockId}`,
			name: stock?.name ?? `Stock #${fill.stockId}`,
			openedAt: state.openedAt,
			closedAt: fill.occurredAt,
			holdingDays: daysBetween(state.openedAt, fill.occurredAt),
			realizedPct:
				state.totalBuy > 0n
					? (moneyToNumber(state.realized) / moneyToNumber(state.totalBuy)) *
						100
					: null,
		});
		open.delete(fill.stockId);
	}
	return terms;
}

/**
 * One book's monthly report. Runs from its own 2nd-of-the-month cron worker,
 * so by the time it fires every closed term from the month is past the public
 * 24-hour disclosure delay. The key is the reported month: a restart or a
 * manual trigger cannot send the same month twice.
 */
export async function sendMonthlyReport(
	book: CapitalBook,
	now: Date,
): Promise<void> {
	const { monthKey, monthLabel, periodStart, periodEnd } =
		monthlyReportWindow(now);
	const reportKey = `${book}:monthly_report:${monthKey}`;
	if (!(await shouldFire(reportKey, MONTHLY_REPORT_COOLDOWN_MS))) return;

	const [config, dailyRows, firstBuyRows, closedTerms] = await Promise.all([
		getCapitalConfig(book),
		db
			.select({
				capturedAt: capitalNavSnapshots.capturedAt,
				navPerUnit: capitalNavSnapshots.navPerUnit,
				investorCount: capitalNavSnapshots.investorCount,
			})
			.from(capitalNavSnapshots)
			.where(
				and(
					eq(capitalNavSnapshots.book, book),
					eq(capitalNavSnapshots.granularity, "daily"),
					lt(capitalNavSnapshots.capturedAt, periodEnd),
				),
			)
			.orderBy(capitalNavSnapshots.capturedAt),
		db
			.select({ at: capitalFills.occurredAt })
			.from(capitalFills)
			.where(and(eq(capitalFills.book, book), eq(capitalFills.side, "buy")))
			.orderBy(capitalFills.occurredAt)
			.limit(1),
		loadMonthlyClosedTerms(book),
	]);
	const daily: MonthlyDailyPoint[] = dailyRows.map((row) => ({
		capturedAt: row.capturedAt,
		navPerUnit: row.navPerUnit,
		investorCount: row.investorCount,
	}));
	const report = buildCapitalMonthlyReport({
		monthKey,
		monthLabel,
		periodStart,
		periodEnd,
		generatedAt: now,
		feeSchedule: [
			{ label: "Daily", feeBps: config.feeRateDailyBps },
			{ label: "Weekly", feeBps: config.feeRateWeeklyBps },
			{ label: "Monthly", feeBps: config.feeRateMonthlyBps },
		],
		withdrawalPerformanceFeeBps: config.withdrawalPerformanceFeeEnabled
			? config.withdrawalPerformanceFeeBps
			: 0,
		exitFeeBps: config.withdrawalExitFeeBps,
		daily,
		firstBuyAt: firstBuyRows[0]?.at ?? null,
		closedTerms,
		disclosureCutoff: book === "live" ? new Date(now.getTime() - DAY_MS) : null,
	});
	if (!report) {
		logger.warn(
			`Monthly report for ${book} ${monthKey} skipped: no daily closes for the month.`,
		);
		return;
	}

	broadcast({
		kind: "monthly_report",
		book,
		title: `${book === "paper" ? "TEST " : ""}Monthly report — ${monthLabel}`,
		body: `Attached is the ${monthLabel} report image, ready for the forum thread. Unit-price returns, drawdown, closed-trade outcomes and fees only; no AUM, position sizes or open positions.`,
		fields: [
			{
				name: "Month",
				value:
					report.monthReturnPct !== null
						? signedPct(report.monthReturnPct)
						: "—",
				inline: true,
			},
			{ name: "Unit price", value: `$${report.unitPriceClose}`, inline: true },
			{
				name: "Closed trades",
				value: String(report.closedTradeCount),
				inline: true,
			},
			{
				name: "Since inception",
				value:
					report.sinceInception.returnPct !== null
						? signedPct(report.sinceInception.returnPct)
						: "—",
				inline: true,
			},
		],
		link:
			book === "paper" ? PAPER_DESK_URL : "https://stocks.blasted-labs.tech/",
		monthlyReport: report,
	});
}

/** Sends the last complete month's report for the live book. */
export async function runStockMonthlyReport(now = new Date()): Promise<void> {
	try {
		await sendMonthlyReport("live", now);
	} catch (error) {
		logger.error(
			`Monthly report failed for live: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export async function runStockDailyDigest(now = new Date()): Promise<void> {
	// Paper is retired: only the live book gets a digest in production.
	try {
		await sendDailyDigest("live", now);
	} catch (error) {
		logger.error(
			`Daily digest failed for live: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	// The owner's book digest above is separate from the opt-in digest each
	// investor receives about their own position.
	await runCapitalInvestorDigests(now);
}

async function pruneMinuteSnapshots(now: Date): Promise<void> {
	if (Date.now() - lastMinutePruneAt < 24 * 60 * 60_000) return;
	lastMinutePruneAt = Date.now();
	const cutoff = new Date(
		now.getTime() - MINUTE_HISTORY_DAYS * 24 * 60 * 60_000,
	);
	try {
		const deleted = await db
			.delete(capitalNavSnapshots)
			.where(
				and(
					eq(capitalNavSnapshots.granularity, "minute"),
					lt(capitalNavSnapshots.capturedAt, cutoff),
				),
			)
			.returning({ id: capitalNavSnapshots.id });
		if (deleted.length > 0) {
			logger.info(`Pruned ${deleted.length} minute NAV snapshot(s).`);
		}
	} catch (error) {
		logger.warn(
			`Minute NAV snapshot retention failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export async function runStockAlertsCycle(): Promise<void> {
	const now = new Date();
	try {
		// Paper is retired: only the live book is evaluated in production.
		try {
			await evaluateBook("live", now);
		} catch (error) {
			logger.error(
				`Capital alerts failed for live: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		await pruneMinuteSnapshots(now);
		await runCapitalPersonalAlertsCycle(now);
	} catch (error) {
		logger.error("Capital alerts cycle failed:", error);
	}
}
