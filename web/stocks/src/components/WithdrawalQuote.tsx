import type { CapitalWithdrawalQuote } from "@sentinel/schemas";
import { useEffect, useState } from "react";

import { money } from "../lib/api";

/** Whole seconds left on a locked quote; 0 once it has expired. */
export function quoteSecondsRemaining(
	validUntilIso: string | null | undefined,
	now = Date.now(),
): number {
	if (!validUntilIso) return 0;
	const until = Date.parse(validUntilIso);
	if (!Number.isFinite(until)) return 0;
	return Math.max(0, Math.ceil((until - now) / 1000));
}

/** Ticks once a second while a quote is on screen. */
export function useQuoteCountdown(
	validUntilIso: string | null | undefined,
): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!validUntilIso) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [validUntilIso]);
	return validUntilIso ? quoteSecondsRemaining(validUntilIso, now) : 0;
}

export function formatCountdown(seconds: number): string {
	const safe = Math.max(0, seconds);
	const minutes = Math.floor(safe / 60);
	return `${minutes}:${String(safe % 60).padStart(2, "0")}`;
}

/** One withdrawal request's public status; liquidity mechanics stay internal. */
export function withdrawalStatusLabel(status: string): string {
	if (status === "queued_liquidity") return "Queued";
	const spaced = status.replace(/_/g, " ");
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * The locked quote breakdown, shared by the investor portfolio and the desk.
 * The request button is driven by the same countdown so an expired quote can
 * never be submitted.
 */
export function WithdrawalQuoteDetails({
	quote,
	remainingSeconds,
}: {
	quote: CapitalWithdrawalQuote;
	remainingSeconds: number;
}) {
	const expired = remainingSeconds <= 0;
	return (
		<div className="space-y-1 rounded-lg border border-border/60 p-3 text-sm">
			<div className="flex justify-between gap-2">
				<span className="text-muted-foreground">Gross</span>
				<span className="tabular">{money(quote.grossValue)}</span>
			</div>
			<div className="flex justify-between gap-2">
				<span className="text-muted-foreground">Performance fee</span>
				<span className="tabular">{money(quote.performanceFee)}</span>
			</div>
			{Number(quote.exitFee) > 0 ? (
				<div className="flex justify-between gap-2">
					<span className="text-muted-foreground">Exit fee</span>
					<span className="tabular">{money(quote.exitFee)}</span>
				</div>
			) : null}
			{Number(quote.lossAmount) > 0 ? (
				<div className="flex justify-between gap-2 text-warning">
					<span>Realised loss</span>
					<span className="tabular">{money(quote.lossAmount)}</span>
				</div>
			) : null}
			{Number(quote.roundingAmount) > 0 ? (
				<div className="flex justify-between gap-2">
					<span className="text-muted-foreground">Rounding stays in lot</span>
					<span className="tabular">{money(quote.roundingAmount)}</span>
				</div>
			) : null}
			<div className="flex justify-between gap-2 border-t border-border/60 pt-1 font-semibold">
				<span>Net to you</span>
				<span className="tabular">{money(quote.netAmount, 0)}</span>
			</div>
			<div
				className={`flex justify-between gap-2 text-xs ${
					expired ? "text-warning" : "text-muted-foreground"
				}`}
			>
				<span>{expired ? "Quote expired" : "Quote expires in"}</span>
				<span className="tabular">
					{expired ? "Get a new quote" : formatCountdown(remainingSeconds)}
				</span>
			</div>
		</div>
	);
}
