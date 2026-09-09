CREATE TYPE "public"."municipality_status" AS ENUM('PROVISIONING', 'ACTIVE', 'ARCHIVED');--> statement-breakpoint
CREATE TYPE "public"."domain_type" AS ENUM('PLATFORM_SUBDOMAIN', 'CUSTOM_DOMAIN');--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"municipality_id" uuid,
	"barangay_id" uuid,
	"actor_id" uuid,
	"actor_role" text,
	"entity_type" text NOT NULL,
	"entity_id" uuid,
	"action" text NOT NULL,
	"previous_values" jsonb,
	"new_values" jsonb,
	"changed_fields" text[],
	"correlation_id" text,
	"ip_address" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "municipalities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"province" text NOT NULL,
	"region" text NOT NULL,
	"psgc_code" text,
	"clerk_org_id" text,
	"status" "municipality_status" DEFAULT 'PROVISIONING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "municipalities_psgc_code_unique" UNIQUE("psgc_code"),
	CONSTRAINT "municipalities_clerk_org_id_unique" UNIQUE("clerk_org_id")
);
--> statement-breakpoint
CREATE TABLE "municipality_branding" (
	"id" uuid PRIMARY KEY NOT NULL,
	"municipality_id" uuid NOT NULL,
	"app_name" text,
	"logo_url" text,
	"favicon_url" text,
	"primary_color" text,
	"secondary_color" text,
	"accent_color" text,
	"header_text" text,
	"footer_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "municipality_branding_municipality_id_unique" UNIQUE("municipality_id")
);
--> statement-breakpoint
CREATE TABLE "municipality_domains" (
	"id" uuid PRIMARY KEY NOT NULL,
	"municipality_id" uuid NOT NULL,
	"hostname" text NOT NULL,
	"domain_type" "domain_type" NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"is_verified" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "municipality_domains_hostname_unique" UNIQUE("hostname")
);
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_municipality_id_municipalities_id_fk" FOREIGN KEY ("municipality_id") REFERENCES "public"."municipalities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "municipality_branding" ADD CONSTRAINT "municipality_branding_municipality_id_municipalities_id_fk" FOREIGN KEY ("municipality_id") REFERENCES "public"."municipalities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "municipality_domains" ADD CONSTRAINT "municipality_domains_municipality_id_municipalities_id_fk" FOREIGN KEY ("municipality_id") REFERENCES "public"."municipalities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_logs_municipality_id_created_at_idx" ON "audit_logs" USING btree ("municipality_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_entity_idx" ON "audit_logs" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "municipalities_status_idx" ON "municipalities" USING btree ("status");--> statement-breakpoint
CREATE INDEX "municipality_domains_municipality_id_idx" ON "municipality_domains" USING btree ("municipality_id");--> statement-breakpoint
CREATE UNIQUE INDEX "municipality_domains_one_primary_idx" ON "municipality_domains" USING btree ("municipality_id") WHERE "municipality_domains"."is_primary";