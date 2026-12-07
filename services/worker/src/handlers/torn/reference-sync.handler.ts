import {
	db,
	notInArray,
	POINTS_MARKET_PRICE_KEY,
	sql,
	tornCalendarActivities,
	tornCrimes,
	tornGyms,
	tornItems,
	tornMarketPrices,
	tornProperties,
	tornStocks,
} from "@sentinel/database";
import type { TornSchema } from "@sentinel/schemas";
import { tornApi } from "@sentinel/torn-api";
import { Logger } from "@sentinel/utils";

const logger = new Logger("Worker", "References");

type ApiGym = {
	name: string;
	stage: number;
	cost: number;
	energy: number;
	strength: number;
	speed: number;
	defense: number;
	dexterity: number;
	note: string;
};

type ApiProperty = {
	id: number | string;
	name?: string;
	cost?: number;
	happy?: number;
	upkeep?: number;
	modifications?: string[];
	staff?: string[];
};

type TornFullReferenceResponse = {
	items?: TornSchema<"TornItem">[];
	crimes?: TornSchema<"TornCrime">[];
	stocks?: TornSchema<"TornStock">[];
	properties?: ApiProperty[];
	gyms?: Record<string, ApiGym>;
};

type PointsMarketResponse = {
	pointsmarket?: Record<string, { cost: number; quantity: number }>;
};

type PointsHistoryResponse = TornSchema<"MarketPointsHistoryResponse">;

/** How many recent daily bars to check when the latest day had no sales. */
const POINTS_HISTORY_LOOKBACK = 7;
/** Points sampled by the listed-market fallback VWAP. */
const POINTS_VWAP_SAMPLE_SIZE = 5_000;

/**
 * Syncs static public reference data from Torn (Items, Crimes, Stocks, Properties, Gyms, Points Market Price).
 */
export async function runReferenceSyncCycle(): Promise<void> {
	const finishSync = logger.time();

	try {
		const [res, marketRes, calRes, historyRes] = (await Promise.all([
			tornApi.getPersonal("/torn", {
				queryParams: {
					selections: ["items", "crimes", "stocks", "properties", "gyms"],
				},
			}),
			tornApi.getPersonal("/market", {
				queryParams: { selections: ["pointsmarket"] },
			}),
			tornApi.getPersonal("/torn/calendar").catch((err) => {
				logger.warn(
					`Failed to fetch Torn calendar in reference sync: ${err instanceof Error ? err.message : String(err)}`,
				);
				return null;
			}),
			tornApi
				.getPersonal("/market/pointshistory", {
					queryParams: { limit: POINTS_HISTORY_LOOKBACK, sort: "DESC" },
				})
				.catch((err) => {
					logger.warn(
						`Failed to fetch points history in reference sync: ${err instanceof Error ? err.message : String(err)}`,
					);
					return null;
				}),
		])) as [
			TornFullReferenceResponse,
			PointsMarketResponse,
			{ calendar?: { competitions?: unknown[]; events?: unknown[] } } | null,
			PointsHistoryResponse | null,
		];

		const now = new Date();

		// Torn's own daily average is the authoritative figure and stays stable
		// across the day, unlike a snapshot of the cheapest live listings. A day
		// with no sales reports a null price, so check the recent bars for the
		// newest one that actually has a price.
		const newestPricedEntry = historyRes?.pointshistory?.find(
			(entry) =>
				typeof entry.price === "number" &&
				Number.isFinite(entry.price) &&
				entry.price > 0,
		);
		const dailyPrice =
			newestPricedEntry && typeof newestPricedEntry.price === "number"
				? Math.round(newestPricedEntry.price)
				: null;

		// Fall back to the volume-weighted top 5,000 listings when Torn has no
		// recent daily price (or the history call failed).
		let sampledQty = 0;
		let vwapPrice = 0;
		if (marketRes.pointsmarket) {
			let totalCost = 0;
			for (const listing of Object.values(marketRes.pointsmarket)) {
				sampledQty += listing.quantity;
				totalCost += listing.cost * listing.quantity;
				if (sampledQty >= POINTS_VWAP_SAMPLE_SIZE) break;
			}
			vwapPrice = sampledQty > 0 ? Math.round(totalCost / sampledQty) : 0;
		}

		const pointsPrice = dailyPrice ?? vwapPrice;
		if (pointsPrice > 0) {
			// A typed numeric column: the legacy blob accepted a
			// double-encoded value and every reader then silently fell back
			// to "price unknown", valuing points payouts at zero.
			await db
				.insert(tornMarketPrices)
				.values({
					refKey: POINTS_MARKET_PRICE_KEY,
					price: pointsPrice,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: tornMarketPrices.refKey,
					set: {
						price: pointsPrice,
						updatedAt: now,
					},
				});

			const source =
				dailyPrice !== null
					? `Torn daily average (circulation: ${newestPricedEntry?.circulation?.toLocaleString() ?? "unknown"})`
					: `top-${POINTS_VWAP_SAMPLE_SIZE.toLocaleString()} VWAP (sample: ${sampledQty.toLocaleString()} points)`;
			logger.info(
				`Updated Points Market Price: $${pointsPrice.toLocaleString()} (${source}).`,
			);
		}

		// Sync Torn Calendar activities to tornCalendarActivities table (24-hour reference lifecycle)
		if (calRes?.calendar) {
			// Torn only ever describes the running year, so a complete response is
			// the full truth for this table. Pruning is gated on both keys being
			// present so a partial payload can never wipe half the calendar.
			const completeResponse =
				Array.isArray(calRes.calendar.competitions) &&
				Array.isArray(calRes.calendar.events);

			const competitions = (calRes.calendar.competitions ?? []) as Array<{
				title: string;
				description: string;
				start: number;
				end: number;
				fixed_start_time?: boolean;
			}>;
			const events = (calRes.calendar.events ?? []) as Array<{
				title: string;
				description: string;
				start: number;
				end: number;
				fixed_start_time?: boolean;
			}>;

			const allActivities: Array<{
				id: string;
				title: string;
				description: string;
				type: "competition" | "event";
				start: number;
				end: number;
				startTime: Date;
				endTime: Date;
				fixedStartTime: boolean;
			}> = [];

			for (const comp of competitions) {
				allActivities.push({
					id: `competition:${comp.start}:${comp.title}`,
					title: comp.title,
					description: comp.description || "",
					type: "competition",
					start: comp.start,
					end: comp.end,
					startTime: new Date(comp.start * 1000),
					endTime: new Date(comp.end * 1000),
					fixedStartTime: comp.fixed_start_time ?? false,
				});
			}

			for (const ev of events) {
				allActivities.push({
					id: `event:${ev.start}:${ev.title}`,
					title: ev.title,
					description: ev.description || "",
					type: "event",
					start: ev.start,
					end: ev.end,
					startTime: new Date(ev.start * 1000),
					endTime: new Date(ev.end * 1000),
					fixedStartTime: ev.fixed_start_time ?? false,
				});
			}

			if (allActivities.length > 0) {
				// Dedupe by id (last wins, as the old per-row loop behaved):
				// Postgres rejects one statement touching a row twice.
				const dedupedActivities = [
					...new Map(allActivities.map((act) => [act.id, act])).values(),
				];
				const currentIds = dedupedActivities.map((act) => act.id);

				await db.transaction(async (tx) => {
					await tx
						.insert(tornCalendarActivities)
						.values(
							dedupedActivities.map((act) => ({
								id: act.id,
								title: act.title,
								description: act.description,
								type: act.type,
								start: act.start,
								end: act.end,
								startTime: act.startTime,
								endTime: act.endTime,
								fixedStartTime: act.fixedStartTime,
								createdAt: now,
								updatedAt: now,
							})),
						)
						.onConflictDoUpdate({
							target: tornCalendarActivities.id,
							set: {
								title: sql`excluded.title`,
								description: sql`excluded.description`,
								type: sql`excluded.type`,
								start: sql`excluded.start`,
								end: sql`excluded.end`,
								startTime: sql`excluded.start_time`,
								endTime: sql`excluded.end_time`,
								fixedStartTime: sql`excluded.fixed_start_time`,
								updatedAt: now,
							},
						});

					// Activity ids embed the start timestamp, so a date Torn moves
					// arrives as a brand new row. Without this prune the table keeps
					// every past year forever and a moved event renders twice.
					if (completeResponse) {
						const removed = await tx
							.delete(tornCalendarActivities)
							.where(notInArray(tornCalendarActivities.id, currentIds))
							.returning({ id: tornCalendarActivities.id });

						if (removed.length > 0) {
							logger.info(
								`Pruned ${removed.length} stale Torn Calendar activities no longer in Torn's running year.`,
							);
						}
					}
				});

				logger.info(
					`Synced ${allActivities.length} Torn Calendar activities (${events.length} events, ${competitions.length} competitions) to tornCalendarActivities table.`,
				);
			}
		}

		if (res.items) {
			const itemsList = Array.isArray(res.items)
				? res.items
				: Object.values(res.items);

			const validItems = itemsList.filter(
				(item): item is TornSchema<"TornItem"> & { id: number } =>
					item !== null &&
					typeof item === "object" &&
					"id" in item &&
					typeof item.id === "number",
			);

			if (validItems.length > 0) {
				// One multi-row upsert per chunk (deduped by id: Postgres
				// rejects one statement touching the same row twice).
				const uniqueItems = [
					...new Map(validItems.map((item) => [item.id, item])).values(),
				];
				const chunkSize = 100;
				for (let i = 0; i < uniqueItems.length; i += chunkSize) {
					const chunk = uniqueItems.slice(i, i + chunkSize);
					await db
						.insert(tornItems)
						.values(
							chunk.map((item) => ({
								id: item.id.toString(),
								name: item.name ?? `Item ${item.id}`,
								data: item,
								createdAt: now,
								updatedAt: now,
							})),
						)
						.onConflictDoUpdate({
							target: tornItems.id,
							set: {
								name: sql`excluded.name`,
								data: sql`excluded.data`,
								updatedAt: now,
							},
						});
				}
				logger.info(`Synced ${validItems.length} Torn Items to SQLite.`);
			}
		}

		if (res.crimes) {
			const crimesList = Array.isArray(res.crimes)
				? res.crimes
				: Object.values(res.crimes);

			const validCrimes = crimesList.filter(
				(crime): crime is TornSchema<"TornCrime"> & { id: number } =>
					crime !== null &&
					typeof crime === "object" &&
					"id" in crime &&
					typeof crime.id === "number",
			);

			if (validCrimes.length > 0) {
				const enrichedCrimes = await Promise.all(
					validCrimes.map(async (crime) => {
						try {
							const subRes = (await tornApi.getPersonal(
								"/torn/{crimeId}/subcrimes",
								{
									pathParams: { crimeId: crime.id },
								},
							)) as { subcrimes?: TornSchema<"TornSubcrime">[] };

							return {
								...crime,
								subcrimes: subRes?.subcrimes ?? [],
							};
						} catch (err) {
							logger.warn(
								`Failed to fetch subcrimes for crime ${crime.id}: ${err instanceof Error ? err.message : String(err)}`,
							);
							return {
								...crime,
								subcrimes: [],
							};
						}
					}),
				);

				const uniqueCrimes = [
					...new Map(enrichedCrimes.map((crime) => [crime.id, crime])).values(),
				];
				const chunkSize = 100;
				for (let i = 0; i < uniqueCrimes.length; i += chunkSize) {
					const chunk = uniqueCrimes.slice(i, i + chunkSize);
					await db
						.insert(tornCrimes)
						.values(
							chunk.map((crime) => ({
								id: crime.id.toString(),
								name: crime.name ?? `Crime ${crime.id}`,
								data: crime,
								createdAt: now,
								updatedAt: now,
							})),
						)
						.onConflictDoUpdate({
							target: tornCrimes.id,
							set: {
								name: sql`excluded.name`,
								data: sql`excluded.data`,
								updatedAt: now,
							},
						});
				}
				logger.info(
					`Synced ${enrichedCrimes.length} Torn Crimes with subcrimes to SQLite.`,
				);
			}
		}

		if (res.stocks) {
			const stocksList = Array.isArray(res.stocks)
				? res.stocks
				: Object.values(res.stocks);

			// The v2 payload keys each stock by `id`; an earlier revision of this
			// filter looked for `stock_id`, which no v2 response contains, so the
			// table silently stayed empty and every consumer fell back to
			// incomplete data.
			const validStocks = stocksList.filter(
				(stock): stock is TornSchema<"TornStock"> & { id: number } =>
					stock !== null &&
					typeof stock === "object" &&
					"id" in stock &&
					typeof stock.id === "number",
			);

			if (validStocks.length > 0) {
				const uniqueStocks = [
					...new Map(validStocks.map((stock) => [stock.id, stock])).values(),
				];
				const chunkSize = 100;
				for (let i = 0; i < uniqueStocks.length; i += chunkSize) {
					const chunk = uniqueStocks.slice(i, i + chunkSize);
					await db
						.insert(tornStocks)
						.values(
							chunk.map((stock) => ({
								id: stock.id.toString(),
								name: stock.name ?? `Stock ${stock.id}`,
								acronym: stock.acronym ?? "",
								// `market` holds the whole stock payload so the market
								// figures and images survive, while `bonus` is split out
								// because the personal stocks ledger reads it directly.
								market: stock.market ?? null,
								bonus: stock.bonus ?? null,
								images: stock.images ?? null,
								createdAt: now,
								updatedAt: now,
							})),
						)
						.onConflictDoUpdate({
							target: tornStocks.id,
							set: {
								name: sql`excluded.name`,
								acronym: sql`excluded.acronym`,
								market: sql`excluded.market`,
								bonus: sql`excluded.bonus`,
								images: sql`excluded.images`,
								updatedAt: now,
							},
						});
				}
				logger.info(`Synced ${validStocks.length} Torn Stocks to SQLite.`);
			}
		}

		if (res.properties) {
			const propList = Array.isArray(res.properties)
				? res.properties
				: Object.values(res.properties);

			const validProps = propList.filter(
				(p): p is ApiProperty =>
					p !== null && typeof p === "object" && "id" in p && Boolean(p.id),
			);

			if (validProps.length > 0) {
				const uniqueProps = [
					...new Map(
						validProps.map((prop) => [String(prop.id), prop]),
					).values(),
				];
				const chunkSize = 100;
				for (let i = 0; i < uniqueProps.length; i += chunkSize) {
					const chunk = uniqueProps.slice(i, i + chunkSize);
					await db
						.insert(tornProperties)
						.values(
							chunk.map((prop) => ({
								id: String(prop.id),
								name: prop.name ?? `Property ${prop.id}`,
								data: prop,
								createdAt: now,
								updatedAt: now,
							})),
						)
						.onConflictDoUpdate({
							target: tornProperties.id,
							set: {
								name: sql`excluded.name`,
								data: sql`excluded.data`,
								updatedAt: now,
							},
						});
				}
				logger.info(`Synced ${validProps.length} Torn Properties to SQLite.`);
			}
		}

		if (res.gyms) {
			const gymsList: Array<Record<string, unknown>> = Array.isArray(res.gyms)
				? (res.gyms as Array<Record<string, unknown>>)
				: Object.values(res.gyms as Record<string, Record<string, unknown>>);

			if (gymsList.length > 0) {
				const gymRows = gymsList.flatMap((gym) => {
					const gymId = String(gym.id ?? "");
					if (!gymId) return [];

					const modifiers = (gym.modifiers ?? {}) as {
						strength?: number;
						speed?: number;
						defense?: number;
						dexterity?: number;
					};

					return [
						{
							id: gymId,
							name: (gym.name as string | undefined) ?? `Gym ${gymId}`,
							stage: Number(gym.stage ?? 0),
							cost: Number(gym.cost ?? 0),
							energy: Number(gym.energy_cost ?? gym.energy ?? 0),
							strength: Number(modifiers.strength ?? gym.strength ?? 0),
							speed: Number(modifiers.speed ?? gym.speed ?? 0),
							defense: Number(modifiers.defense ?? gym.defense ?? 0),
							dexterity: Number(modifiers.dexterity ?? gym.dexterity ?? 0),
							note: (gym.note as string | null | undefined) ?? null,
							createdAt: now,
							updatedAt: now,
						},
					];
				});
				const uniqueGymRows = [
					...new Map(gymRows.map((row) => [row.id, row])).values(),
				];

				if (uniqueGymRows.length > 0) {
					await db
						.insert(tornGyms)
						.values(uniqueGymRows)
						.onConflictDoUpdate({
							target: tornGyms.id,
							set: {
								name: sql`excluded.name`,
								stage: sql`excluded.stage`,
								cost: sql`excluded.cost`,
								energy: sql`excluded.energy`,
								strength: sql`excluded.strength`,
								speed: sql`excluded.speed`,
								defense: sql`excluded.defense`,
								dexterity: sql`excluded.dexterity`,
								note: sql`excluded.note`,
								updatedAt: now,
							},
						});
				}
				logger.info(`Synced ${gymsList.length} Torn Gyms to SQLite.`);
			}
		}

		finishSync();
	} catch (err) {
		logger.error("Failed to sync public Torn reference data:", err);
	}
}
