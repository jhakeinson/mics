-- §44's merge, as the one column that keeps the absorbed record resolving
-- (#96, PRD §44, §53; ADR-0006).
--
-- No `ALTER TYPE`: `resident_status` has held `MERGED` since Phase 6 declared
-- it, precisely so this phase adds a transition rather than an enum value in
-- the middle of a phase whose other tickets are already writing the column.
-- And no index: the exclusion of merged records from §50's list, its count and
-- §51's search landed with #91, which moved #81's partial index onto the same
-- `residentInCirculation` predicate the reads use — so nothing here touches
-- the plan that `pnpm test:scale` measures.
--
-- What is added is `merged_into_id` and the two constraints that make it mean
-- something:
--
--   * the composite foreign key, against `(municipality_id, id)`, which is why
--     "a merge cannot be attempted across municipalities" is a row the
--     database refuses rather than a rule a module remembers; and
--   * the equivalence between the pointer and the status, which is why there
--     is no such thing as a record merged into nobody — the state that would
--     turn an old resident code on a form into a dead end — and no such thing
--     as a record still in circulation carrying a survivor.
--
-- The second check refuses a self-pointer, which the reference above would
-- otherwise accept: a resident is not a duplicate of themself, and a row
-- pointing at itself is one `findResidentOrSurvivor` would follow forever.
--
-- Nothing is backfilled and nothing can be: no row carried `MERGED` before
-- this migration, because until #96 there was no way to write it.

ALTER TABLE "residents" ADD COLUMN "merged_into_id" uuid;--> statement-breakpoint
ALTER TABLE "residents" ADD CONSTRAINT "residents_merged_into_fk" FOREIGN KEY ("municipality_id","merged_into_id") REFERENCES "public"."residents"("municipality_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "residents" ADD CONSTRAINT "residents_merged_into_id_status" CHECK (("residents"."status" = 'MERGED') = ("residents"."merged_into_id" is not null));--> statement-breakpoint
ALTER TABLE "residents" ADD CONSTRAINT "residents_merged_into_id_not_self" CHECK ("residents"."merged_into_id" is null or "residents"."merged_into_id" <> "residents"."id");