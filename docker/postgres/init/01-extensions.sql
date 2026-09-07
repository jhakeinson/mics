-- Extensions the MICS schema depends on. Neon has these available too; keep a
-- matching `CREATE EXTENSION IF NOT EXISTS` in the first Drizzle migration so
-- both databases converge.

-- Fuzzy name matching for duplicate detection (PRD §42).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Accent/case-insensitive normalization of names (PRD §59 normalized_name).
CREATE EXTENSION IF NOT EXISTS unaccent;
