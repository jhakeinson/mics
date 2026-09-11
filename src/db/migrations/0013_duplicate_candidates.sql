-- §42's duplicate candidates, and the constraint on `residents` they need
-- (PRD §41, §42, §44, §58; #92).
--
-- **The order of the statements matters.** `residents_municipality_id_id_key`
-- is created first because the two composite foreign keys below reference it,
-- and PostgreSQL refuses a foreign key whose target has no matching unique
-- constraint. The generator emits it last; it is moved here deliberately, and
-- moving it back would make this migration fail on a fresh database.
--
-- `src/db/schema/duplicate-candidates.ts` is the argument for the shape — why
-- the pair is the row's identity, why the ordering is a `CHECK` rather than a
-- convention, and why the resident references carry the municipality.
ALTER TABLE "residents" ADD CONSTRAINT "residents_municipality_id_id_key" UNIQUE("municipality_id","id");--> statement-breakpoint
CREATE TYPE "public"."duplicate_candidate_status" AS ENUM('PENDING', 'CONFIRMED_DUPLICATE', 'NOT_DUPLICATE', 'MERGED');--> statement-breakpoint
CREATE TABLE "duplicate_candidates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"municipality_id" uuid NOT NULL,
	"resident_a_id" uuid NOT NULL,
	"resident_b_id" uuid NOT NULL,
	"score" integer NOT NULL,
	"threshold" integer NOT NULL,
	"signals" jsonb NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" "duplicate_candidate_status" DEFAULT 'PENDING' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "duplicate_candidates_municipality_id_pair_key" UNIQUE("municipality_id","resident_a_id","resident_b_id"),
	CONSTRAINT "duplicate_candidates_canonical_pair" CHECK ("duplicate_candidates"."resident_a_id" < "duplicate_candidates"."resident_b_id")
);
--> statement-breakpoint
ALTER TABLE "duplicate_candidates" ADD CONSTRAINT "duplicate_candidates_municipality_id_municipalities_id_fk" FOREIGN KEY ("municipality_id") REFERENCES "public"."municipalities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "duplicate_candidates" ADD CONSTRAINT "duplicate_candidates_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "duplicate_candidates" ADD CONSTRAINT "duplicate_candidates_resident_a_fk" FOREIGN KEY ("municipality_id","resident_a_id") REFERENCES "public"."residents"("municipality_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "duplicate_candidates" ADD CONSTRAINT "duplicate_candidates_resident_b_fk" FOREIGN KEY ("municipality_id","resident_b_id") REFERENCES "public"."residents"("municipality_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "duplicate_candidates_municipality_id_status_idx" ON "duplicate_candidates" USING btree ("municipality_id","status");--> statement-breakpoint
CREATE INDEX "duplicate_candidates_municipality_id_resident_b_id_idx" ON "duplicate_candidates" USING btree ("municipality_id","resident_b_id");
