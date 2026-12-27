import { tctDate } from "../lib/api";
import { cn } from "../lib/utils";

/**
 * Freshness for a live book: the server's as-of date plus the UTC time the
 * snapshot was last fetched.
 */
export function LiveStatus({
	asOfIso,
	lastUpdatedAt,
	className,
}: {
	asOfIso?: string | null;
	lastUpdatedAt: number | null;
	className?: string;
}) {
	const updatedAtIso =
		lastUpdatedAt === null ? null : new Date(lastUpdatedAt).toISOString();

	return (
		<p
			className={cn(
				"flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-muted-foreground",
				className,
			)}
		>
			{asOfIso ? <span>As of {tctDate(asOfIso)}</span> : null}
			{updatedAtIso ? (
				<>
					{asOfIso ? <span aria-hidden="true">·</span> : null}
					<span>Updated {updatedAtIso.slice(11, 19)} UTC</span>
				</>
			) : null}
		</p>
	);
}
