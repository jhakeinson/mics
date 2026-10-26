-- Phase 12 / #13, PRD §§82–83: the existing tenant/barangay index
-- cannot cover the date-of-birth crossing used by minors/seniors reports.
-- At 450k synthetic rows the municipal crossing read 13,225 buffers before,
-- 2,043 after, with zero heap fetches. The barangay crossing fell 4,999 -> 54.
-- Keep the narrower list/count index: those plans still choose it.
CREATE INDEX "residents_scoped_birth_date_in_circulation_idx" ON "residents" USING btree ("municipality_id","barangay_id","date_of_birth") WHERE "residents"."deleted_at" is null and "residents"."status" not in ('MERGED');