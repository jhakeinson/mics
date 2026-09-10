CREATE TYPE "public"."pending_scope_drop_reason" AS ENUM('BARANGAY_INACTIVE');--> statement-breakpoint
CREATE TABLE "pending_invitations" (
	"clerk_invitation_id" text PRIMARY KEY NOT NULL,
	"municipality_id" uuid NOT NULL,
	"email_address" text NOT NULL,
	"role" text NOT NULL,
	"barangay_id" uuid,
	"invited_by" uuid,
	"invited_by_role" text,
	"expires_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"clerk_user_id" text,
	"dropped_reason" "pending_scope_drop_reason",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pending_invitations" ADD CONSTRAINT "pending_invitations_municipality_id_municipalities_id_fk" FOREIGN KEY ("municipality_id") REFERENCES "public"."municipalities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_invitations" ADD CONSTRAINT "pending_invitations_barangay_id_barangays_id_fk" FOREIGN KEY ("barangay_id") REFERENCES "public"."barangays"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_invitations" ADD CONSTRAINT "pending_invitations_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pending_invitations_live_address_key" ON "pending_invitations" USING btree ("municipality_id","email_address") WHERE resolved_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "pending_invitations_dropped_member_key" ON "pending_invitations" USING btree ("municipality_id","clerk_user_id") WHERE dropped_reason is not null;--> statement-breakpoint
CREATE INDEX "pending_invitations_municipality_id_email_address_idx" ON "pending_invitations" USING btree ("municipality_id","email_address");