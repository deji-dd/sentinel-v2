import type { CapitalWithdrawalQuote } from "@sentinel/schemas";

/**
 * A withdrawal quote is a server-side price lock for 15 minutes. Keeping the
 * form values and the quote in sessionStorage lets a reload continue that same
 * lock instead of throwing it away and starting a fresh one.
 */
export interface WithdrawalDraft {
	investorId?: string;
	investmentId?: string;
	amount: string;
	quote: CapitalWithdrawalQuote | null;
}

export function withdrawalDraftKey(scope: string, id: string): string {
	return `blasted-stocks:withdrawal-draft:${scope}:${id}`;
}

export function loadWithdrawalDraft(key: string): WithdrawalDraft | null {
	if (typeof window === "undefined") return null;
	try {
		const raw = window.sessionStorage.getItem(key);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<WithdrawalDraft>;
		if (typeof parsed.amount !== "string") return null;

		const quote = parsed.quote;
		const validQuote =
			quote &&
			typeof quote.quoteId === "string" &&
			typeof quote.validUntilIso === "string" &&
			Date.parse(quote.validUntilIso) > Date.now()
				? quote
				: null;

		return {
			investorId:
				typeof parsed.investorId === "string" ? parsed.investorId : undefined,
			investmentId:
				typeof parsed.investmentId === "string"
					? parsed.investmentId
					: undefined,
			amount: parsed.amount,
			quote: validQuote,
		};
	} catch {
		return null;
	}
}

export function saveWithdrawalDraft(key: string, draft: WithdrawalDraft): void {
	if (typeof window === "undefined") return;
	try {
		if (
			!draft.amount &&
			!draft.quote &&
			!draft.investorId &&
			!draft.investmentId
		) {
			window.sessionStorage.removeItem(key);
			return;
		}
		window.sessionStorage.setItem(key, JSON.stringify(draft));
	} catch {
		// Private browsing or a full storage quota should never break the flow.
	}
}

export function clearWithdrawalDraft(key: string): void {
	if (typeof window === "undefined") return;
	try {
		window.sessionStorage.removeItem(key);
	} catch {
		// ignore
	}
}
