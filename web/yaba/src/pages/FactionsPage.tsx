import { useEffect, useMemo, useState } from "react";

import { EmptyState } from "@/components/EmptyState";
import { FetchError } from "@/components/FetchError";
import { PageHeader } from "@/components/PageHeader";
import { PageLoader } from "@/components/PageLoader";
import { Pagination, ScrollX } from "@/components/ScrollX";
import { SectionCard } from "@/components/SectionCard";
import { StatCard, StatGrid } from "@/components/StatCard";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { api } from "@/lib/api";
import { describeError, formatNumber } from "@/lib/format";
import type { FactionRow, StatusResponse } from "@/lib/types";

const PAGE_SIZE = 25;

export function FactionsPage() {
	const [status, setStatus] = useState<StatusResponse | null>(null);
	const [factions, setFactions] = useState<FactionRow[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [page, setPage] = useState(1);

	useEffect(() => {
		let active = true;
		const load = async () => {
			const [statusRes, factionsRes] = await Promise.all([
				api.v2.yaba.status.get(),
				api.v2.yaba.factions.get(),
			]);
			if (!active) return;

			if (statusRes.error) {
				setError(
					describeError(statusRes.error) ?? "Unable to load collector status.",
				);
			} else if (statusRes.data && "lastRun" in statusRes.data) {
				setStatus(statusRes.data);
			}

			if (factionsRes.error) {
				setError(
					describeError(factionsRes.error) ?? "Unable to load factions.",
				);
			} else if (factionsRes.data && "factions" in factionsRes.data) {
				setFactions(factionsRes.data.factions);
			}
			setLoading(false);
		};

		void load().catch((cause: unknown) => {
			if (!active) return;
			setError(describeError(cause) ?? "Unable to load the report.");
			setLoading(false);
		});

		return () => {
			active = false;
		};
	}, []);

	const pageCount = Math.max(1, Math.ceil(factions.length / PAGE_SIZE));
	const currentPage = Math.min(page, pageCount);
	const visibleFactions = useMemo(
		() =>
			factions.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
		[factions, currentPage],
	);
	const hasLeaderNames = factions.some((faction) =>
		Boolean(faction.leaderName),
	);

	return (
		<>
			<PageHeader title="Tracked factions" />

			{error ? <FetchError message={error} /> : null}

			<StatGrid>
				<StatCard
					label="Factions"
					value={formatNumber(
						status && "factionCount" in status
							? status.factionCount
							: factions.length,
					)}
				/>
				<StatCard
					label="Members"
					value={formatNumber(
						status && "memberCount" in status ? status.memberCount : null,
					)}
				/>
			</StatGrid>

			<SectionCard
				title="Factions"
				description="Each row links to the member leaderboard for that faction."
				flush
			>
				{loading ? (
					<div className="p-4 sm:p-6">
						<PageLoader variant="inline" label="Loading factions..." />
					</div>
				) : factions.length === 0 ? (
					<div className="p-4 sm:p-6">
						<EmptyState
							title="No tracked factions"
							description="Factions appear here once an administrator adds them."
						/>
					</div>
				) : (
					<>
						<ScrollX>
							<Table className="min-w-170">
								<TableHeader>
									<TableRow>
										<TableHead>Faction</TableHead>
										<TableHead>Type</TableHead>
										<TableHead className="text-right">Members</TableHead>
										{hasLeaderNames ? <TableHead>Leader</TableHead> : null}
										<TableHead className="text-right">Report</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{visibleFactions.map((faction) => (
										<TableRow key={faction.factionId}>
											<TableCell className="min-w-0 max-w-60 truncate font-medium">
												{faction.tag ? `[${faction.tag}] ` : ""}
												{faction.name}
											</TableCell>
											<TableCell>
												<StatusBadge
													tone={faction.type === "combat" ? "primary" : "info"}
												>
													{faction.type.charAt(0).toUpperCase() +
														faction.type.slice(1)}
												</StatusBadge>
											</TableCell>
											<TableCell className="text-right font-mono tabular-nums">
												{formatNumber(faction.membersCount)}
											</TableCell>
											{hasLeaderNames ? (
												<TableCell>
													{faction.leaderId === null ||
													faction.leaderName === null ? (
														"--"
													) : (
														<a
															href={`https://www.torn.com/profiles.php?XID=${faction.leaderId}`}
															target="_blank"
															rel="noopener noreferrer"
															className="font-medium text-primary underline-offset-4 hover:underline"
														>
															{faction.leaderName} [{faction.leaderId}]
														</a>
													)}
												</TableCell>
											) : null}
											<TableCell className="text-right">
												<Button asChild variant="ghost" size="xs">
													<a href={`#/members?factionId=${faction.factionId}`}>
														Members
													</a>
												</Button>
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						</ScrollX>
						<Pagination
							page={currentPage}
							pageCount={pageCount}
							onPageChange={setPage}
							label={`Showing ${(currentPage - 1) * PAGE_SIZE + 1}–${Math.min(currentPage * PAGE_SIZE, factions.length)} of ${factions.length}`}
						/>
					</>
				)}
			</SectionCard>
		</>
	);
}
