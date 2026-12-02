import { RankingOverview } from "@/components/RankingOverview";

export function CombatOverviewPage() {
	return (
		<RankingOverview
			scope="faction"
			factionType="combat"
			title="Combat factions"
			description="Combat factions ranked across the selected window from the selected activity signals."
			statCards={[]}
		/>
	);
}
