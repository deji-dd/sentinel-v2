import type {
	MapLabel,
	UserMap,
} from "../components/painter/TacticalMapCanvas";
import { MAP_COLOR_PALETTE } from "./map-palette";
import type { TornTerritoryColors } from "./torn-territory-colors";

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
	tornTerritoryColors: TornTerritoryColors = {},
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
			color: pickTornFactionColor(
				faction.territories,
				tornTerritoryColors,
				MAP_COLOR_PALETTE[index % MAP_COLOR_PALETTE.length]?.value ??
					MAP_COLOR_PALETTE[0].value,
			),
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

/**
 * Torn paints every territory owned by a faction in that faction's colour, so
 * the most common fill among its territories is its real map colour. Fall
 * back to the palette when the bundled SVG has no usable colour for a
 * faction (for example, a faction that only appeared after the SVG refresh).
 */
export function pickTornFactionColor(
	territoryIds: readonly string[],
	territoryColors: TornTerritoryColors,
	fallback: string,
): string {
	const counts = new Map<string, number>();
	for (const territoryId of territoryIds) {
		const color = territoryColors[territoryId];
		if (!color) continue;
		counts.set(color, (counts.get(color) ?? 0) + 1);
	}

	let best: string | undefined;
	let bestCount = 0;
	for (const [color, count] of counts) {
		if (
			count > bestCount ||
			(count === bestCount && best !== undefined && color < best)
		) {
			best = color;
			bestCount = count;
		}
	}

	return best ?? fallback;
}
