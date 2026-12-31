type Territories = Record<string, { neighbors?: string[] }>;

/**
 * Torn only lets a faction claim a territory that borders one it already
 * owns. The first territory of a layer can be anywhere; every later claim
 * must be adjacent to at least one already-claimed territory.
 */
export function canClaimTerritory(
	territoryId: string,
	claimedTerritoryIds: readonly string[],
	territories: Territories | null | undefined,
): boolean {
	if (claimedTerritoryIds.length === 0) return true;
	if (claimedTerritoryIds.includes(territoryId)) return true;
	if (!territories) return false;

	const neighbors = new Set(territories[territoryId]?.neighbors ?? []);
	for (const claimedId of claimedTerritoryIds) {
		if (neighbors.has(claimedId)) return true;
		// Be tolerant of one-sided neighbour data in imported blueprints.
		if (territories[claimedId]?.neighbors?.includes(territoryId)) return true;
	}
	return false;
}
