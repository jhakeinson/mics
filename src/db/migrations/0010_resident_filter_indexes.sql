CREATE INDEX "residents_municipality_id_created_at_idx" ON "residents" USING btree ("municipality_id","created_at");--> statement-breakpoint
CREATE INDEX "residents_municipality_id_updated_at_idx" ON "residents" USING btree ("municipality_id","updated_at");
