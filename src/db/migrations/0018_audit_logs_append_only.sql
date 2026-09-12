-- The audit trail is append-only in the database, not only by convention
-- (#109, §46, CODING_STANDARDS 4.6).
--
-- Application code has never updated or deleted an audit row, and
-- `tests/unit/audit-append-only-contract.test.ts` is what keeps it that way by
-- reading the source. That test guards the paths that exist today; it cannot
-- guard a psql session, a migration written in a hurry, or an ORM call issued
-- from somewhere nobody thought to scan. This migration is the half that does
-- not depend on anybody remembering.
--
-- Two layers, both of which refuse with the same SQLSTATE — `42501`,
-- `insufficient_privilege` — so a caller sees one failure whichever of them
-- fired.
--
-- **The revocation.** `UPDATE` and `DELETE` are taken away from `PUBLIC` and
-- from the role applying this migration, which in every environment MICS runs
-- in today is also the role the application connects as and the owner of the
-- table. **Owning a table does not exempt a role from its ACL**: revoking a
-- privilege from the owner genuinely denies the owner, and on Neon — where
-- `neondb_owner` is not a superuser — this alone is what refuses the write.
--
-- **What the revocation does not cover, stated rather than implied:**
--
--   * A **superuser bypasses ACL checks entirely.** The local docker-compose
--     database and the pull-request gate's service container both run as
--     `mics`, which is a superuser, so in the test database the revocation is
--     inert and the trigger is the whole of the enforcement. That is not a
--     flaw in the test environment to be corrected later — it is the reason
--     there is a trigger at all.
--   * The **owner can grant the privileges back to itself** in one statement.
--     A revocation against the owner is a guard rail, not a lock; it stops the
--     accidental `UPDATE`, not somebody who has decided to write one.
--   * A deployment whose application role is **not** the migration role, and
--     which was granted its privileges by a blanket
--     `GRANT ... ON ALL TABLES IN SCHEMA public`, keeps them: this statement
--     names `current_user` and `PUBLIC` and nothing else, because there is no
--     portable way for a migration to know what the application connects as.
--     Such a deployment should revoke from that role too — and would still be
--     covered by the trigger in the meantime.
--
-- **The trigger** is what holds when the revocation does not. It raises, so it
-- applies to the owner and to a superuser alike, and it is `FOR EACH
-- STATEMENT` rather than `FOR EACH ROW`: a row-level trigger never fires for
-- an `UPDATE ... WHERE false`, which would let a statement aimed at the trail
-- return success and teach somebody the call is allowed. A superuser can still
-- `ALTER TABLE audit_logs DISABLE TRIGGER` or drop it; nothing inside one
-- database can stop the role that owns it. Tamper-evidence beyond this point
-- is a retention and off-site concern (§46's long-term storage), not a
-- constraint.
--
-- **`TRUNCATE` is deliberately left alone, and that is the largest thing
-- neither layer covers.** It is a privilege of its own, it fires only
-- `BEFORE TRUNCATE` triggers, and one statement would empty the trail. Both
-- protections were weighed and both cost the test suite its teardown: a
-- `BEFORE TRUNCATE` trigger binds a superuser, so the integration suite —
-- which resets `audit_logs` between tests — would stop working everywhere;
-- and revoking the privilege would do the same the day the suite is pointed at
-- a Neon branch, where the role is an ordinary owner (AGENTS.md's `CI
-- overrides these with an ephemeral Neon branch`). So a truncation of the
-- trail is refused by nothing here, and is instead guarded where it can be
-- without that cost: the source scan treats `truncate` and `drop table`
-- against `audit_logs` as forbidden a path as an update, so no *application*
-- code can carry one.
--
-- The message names the repair, because the person reading it is usually the
-- person about to correct a mislabelled entry: append a compensating entry,
-- never edit the row that recorded the mistake.
CREATE OR REPLACE FUNCTION "audit_logs_append_only"() RETURNS trigger
	LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION
		'audit_logs is append-only: % is refused (PRD 46, CODING_STANDARDS 4.6). Correct a mistaken entry by appending a compensating one, never by editing the row that recorded it.',
		TG_OP
		USING ERRCODE = 'insufficient_privilege';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "audit_logs_no_update_or_delete"
	BEFORE UPDATE OR DELETE ON "audit_logs"
	FOR EACH STATEMENT EXECUTE FUNCTION "audit_logs_append_only"();--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM PUBLIC;--> statement-breakpoint
DO $$
BEGIN
	EXECUTE format('REVOKE UPDATE, DELETE ON TABLE %I.%I FROM %I', 'public', 'audit_logs', current_user);
END;
$$;
