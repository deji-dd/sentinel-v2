import type {
	MapLabel,
	UserMap,
} from "../components/painter/TacticalMapCanvas";
import { MAP_COLOR_PALETTE, upgradeLegacyPaletteColor } from "./map-palette";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim() ? value : fallback;
}

function asNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Normalizes an imported JSON payload into a map the UI can always render.
 * Returns null only when the payload is not a map at all; anything with a
 * usable name and label list is repaired with safe defaults instead of being
 * allowed to crash rendering later.
 */
export function normalizeImportedMap(value: unknown): UserMap | null {
	if (!isRecord(value)) return null;
	if (typeof value.name !== "string" || !value.name.trim()) return null;
	if (!Array.isArray(value.labels)) return null;

	const usedIds = new Set<string>();
	const labels: MapLabel[] = value.labels.map((raw, index) => {
		const label = isRecord(raw) ? raw : {};
		let id = asString(label.id, `faction-import-${index}`);
		if (usedIds.has(id)) {
			id = `faction-import-${index}`;
			while (usedIds.has(id)) id = `${id}-${index}`;
		}
		usedIds.add(id);

		return {
			id,
			text: asString(label.text, `Faction ${index + 1}`),
			color: upgradeLegacyPaletteColor(
				asString(label.color, MAP_COLOR_PALETTE[0].value),
			),
			enabled: typeof label.enabled === "boolean" ? label.enabled : true,
			territories: Array.isArray(label.territories)
				? label.territories.filter(
						(tid): tid is string => typeof tid === "string",
					)
				: [],
			respect: asNumber(label.respect),
			sectors: asNumber(label.sectors),
			rackets: asNumber(label.rackets),
		};
	});

	if (labels.length === 0) return null;

	const assignments: Record<string, string> = {};
	if (isRecord(value.assignments)) {
		for (const [tid, lid] of Object.entries(value.assignments)) {
			if (typeof lid === "string") assignments[tid] = lid;
		}
	}

	return {
		...(typeof value.id === "string" ? { id: value.id } : {}),
		name: value.name.trim(),
		labels,
		assignments,
		...(typeof value.isPublic === "boolean"
			? { isPublic: value.isPublic }
			: {}),
	};
}
