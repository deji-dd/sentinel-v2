-- Deposits are recorded manually from the desk. Incoming money-log events are
-- no longer flagged as unmatched issues, so retire any open notifications from
-- the removed feature.
UPDATE capital_reconciliation_issues
SET status = 'ignored',
	resolved_at = now(),
	resolution_note = 'Incoming-payment flagging removed; deposits are recorded from the desk.',
	updated_at = now()
WHERE book = 'live'
	AND kind = 'unmatched_deposit'
	AND status = 'open';
