import type {
	MapLabel,
	UserMap,
} from "../components/painter/TacticalMapCanvas";

export interface LiveOwnershipFaction {
	/** Torn faction id: the stable key even when names collide. */
	id: number;
	name: string;
	territoryIds: string[];
}

export interface LiveOwnershipResponse {
	factions: LiveOwnershipFaction[];
	updatedAt?: string;
}

const IMPORT_COLORS = [
	"#3b82f6",
	"#ef4444",
	"#10b981",
	"#f59e0b",
	"#8b5cf6",
	"#ec4899",
	"#06b6d4",
	"#f97316",
	"#84cc16",
	"#64748b",
];

export const LIVE_MAP_NAME = "Torn Map (Live)";

/**
 * Turns the live ownership snapshot into a selector map. Each faction becomes
 * one layer keyed by its Torn faction id (so duplicate names stay separate
 * layers), and territories with no owner are absent from every layer so they
 * stay unclaimed on the canvas.
 */
export function buildLiveTornMap(
	ownership: LiveOwnershipResponse,
	name: string = LIVE_MAP_NAME,
): UserMap {
	const rawFactions = Array.isArray(ownership.factions)
		? ownership.factions
		: [];
	const factionsById = new Map<
		number,
		{ name: string; territories: string[] }
	>();
	const claimed = new Set<string>();

	for (const faction of rawFactions) {
		const factionId = faction?.id;
		if (
			typeof factionId !== "number" ||
			!Number.isFinite(factionId) ||
			factionId <= 0
		) {
			continue;
		}
		const factionName =
			typeof faction?.name === "string" && faction.name.trim()
				? faction.name.trim()
				: `Faction #${factionId}`;
		const entry = factionsById.get(factionId) ?? {
			name: factionName,
			territories: [],
		};
		if (
			entry.name.startsWith("Faction #") &&
			!factionName.startsWith("Faction #")
		) {
			entry.name = factionName;
		}

		const ids = Array.isArray(faction?.territoryIds)
			? faction.territoryIds
			: [];
		for (const tid of ids) {
			// A territory can only belong to one layer; first faction wins.
			if (typeof tid !== "string" || !tid || claimed.has(tid)) continue;
			claimed.add(tid);
			entry.territories.push(tid);
		}
		factionsById.set(factionId, entry);
	}

	const labels: MapLabel[] = [];
	const assignments: Record<string, string> = {};
	let index = 0;

	for (const [factionId, faction] of factionsById) {
		if (faction.territories.length === 0) continue;

		const id = `faction-live-${factionId}`;
		labels.push({
			id,
			text: faction.name,
			color: IMPORT_COLORS[index % IMPORT_COLORS.length] ?? "#3b82f6",
			enabled: true,
			territories: faction.territories,
			respect: 0,
			sectors: 0,
			rackets: 0,
		});
		for (const tid of faction.territories) assignments[tid] = id;
		index += 1;
	}

	return { name, labels, assignments };
}
