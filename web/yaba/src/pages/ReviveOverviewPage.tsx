import { RankingOverview } from "@/components/RankingOverview";

export function ReviveOverviewPage() {
	return (
		<RankingOverview
			scope="faction"
			factionType="revive"
			title="Revive factions"
			description="Revive-focused factions ranked across the selected window from the selected activity signals."
			statCards={[]}
		/>
	);
}
