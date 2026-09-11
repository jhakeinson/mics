-- §44's review queue, as an index (PRD §44, §82; #95).
--
-- The queue's one ordering — the highest-scoring pending candidate first, tied
-- on the candidate's own id — read from the index rather than by sorting a
-- municipality's whole backlog. Partial on `PENDING`, so it holds the work
-- that is left rather than the history of everything ever decided, and so the
-- planner can match it against the queue's own predicate.
--
-- `src/db/schema/duplicate-candidates.ts` is the argument for the shape.
CREATE INDEX "duplicate_candidates_pending_queue_idx" ON "duplicate_candidates" USING btree ("municipality_id","score" DESC NULLS LAST,"id") WHERE "duplicate_candidates"."status" = 'PENDING';
