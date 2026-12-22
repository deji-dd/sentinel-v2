-- The live money records are append-only at the database level.
--
-- A capital correction must be a new, compensating transaction, never an edit
-- or deletion of a historical row. Paper is a disposable test fixture, so its
-- rows remain mutable for resets.
CREATE OR REPLACE FUNCTION capital_live_book_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF OLD.book = 'live' THEN
		RAISE EXCEPTION '% is append-only for the live book (attempted %)',
			TG_TABLE_NAME, TG_OP
			USING ERRCODE = 'check_violation';
	END IF;
	IF TG_OP = 'DELETE' THEN
		RETURN OLD;
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint

CREATE TRIGGER capital_transactions_live_immutable
BEFORE UPDATE OR DELETE ON capital_transactions
FOR EACH ROW EXECUTE FUNCTION capital_live_book_immutable();--> statement-breakpoint

CREATE TRIGGER capital_audit_log_live_immutable
BEFORE UPDATE OR DELETE ON capital_audit_log
FOR EACH ROW EXECUTE FUNCTION capital_live_book_immutable();--> statement-breakpoint

-- TRUNCATE bypasses row-level triggers, so guard it separately. Only a live
-- row makes it unsafe; an empty/paper-only table can still be cleared.
CREATE OR REPLACE FUNCTION capital_live_book_no_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_TABLE_NAME = 'capital_transactions' THEN
		IF EXISTS (SELECT 1 FROM capital_transactions WHERE book = 'live') THEN
			RAISE EXCEPTION 'capital_transactions cannot be truncated while live rows exist'
				USING ERRCODE = 'check_violation';
		END IF;
	ELSIF TG_TABLE_NAME = 'capital_audit_log' THEN
		IF EXISTS (SELECT 1 FROM capital_audit_log WHERE book = 'live') THEN
			RAISE EXCEPTION 'capital_audit_log cannot be truncated while live rows exist'
				USING ERRCODE = 'check_violation';
		END IF;
	END IF;
	RETURN NULL;
END;
$$;--> statement-breakpoint

CREATE TRIGGER capital_transactions_live_no_truncate
BEFORE TRUNCATE ON capital_transactions
FOR EACH STATEMENT EXECUTE FUNCTION capital_live_book_no_truncate();--> statement-breakpoint

CREATE TRIGGER capital_audit_log_live_no_truncate
BEFORE TRUNCATE ON capital_audit_log
FOR EACH STATEMENT EXECUTE FUNCTION capital_live_book_no_truncate();
