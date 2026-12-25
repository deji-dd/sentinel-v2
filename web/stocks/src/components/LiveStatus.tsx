import { useEffect, useState } from "react";

import { tctDate } from "../lib/api";
import { cn } from "../lib/utils";

function relativeAge(updatedAt: number, now: number): string {
	const seconds = Math.max(0, Math.round((now - updatedAt) / 1000));
	if (seconds < 10) return "just now";
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Freshness for a live book. The server's as-of date alone cannot tell a
 * reader whether a number arrived a second or an hour ago.
 */
export function LiveStatus({
	asOfIso,
	lastUpdatedAt,
	connected,
	className,
}: {
	asOfIso?: string | null;
	lastUpdatedAt: number | null;
	connected: boolean;
	className?: string;
}) {
	const [now, setNow] = useState(() => Date.now());
	const [flash, setFlash] = useState(false);

	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 5_000);
		return () => window.clearInterval(timer);
	}, []);

	useEffect(() => {
		if (lastUpdatedAt === null) return;
		setFlash(true);
		const timer = window.setTimeout(() => setFlash(false), 900);
		return () => window.clearTimeout(timer);
	}, [lastUpdatedAt]);

	const updatedAtIso =
		lastUpdatedAt === null ? null : new Date(lastUpdatedAt).toISOString();
	const ageText =
		lastUpdatedAt === null ? null : relativeAge(lastUpdatedAt, now);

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
					<span className="inline-flex items-center gap-1.5">
						<span
							aria-hidden="true"
							className={cn(
								"size-1.5 rounded-full transition-[background-color,opacity] duration-700",
								connected ? "bg-success" : "bg-muted-foreground",
								flash ? "opacity-100" : "opacity-40",
							)}
						/>
						Updated {updatedAtIso.slice(11, 19)} UTC · {ageText}
					</span>
				</>
			) : null}
		</p>
	);
}
