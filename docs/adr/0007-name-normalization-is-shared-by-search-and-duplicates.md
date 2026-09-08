# One normalized name serves both search and duplicate detection

Resident search (§51) and duplicate detection (§42) both need to treat "Peña"
and "Pena", or "Dela Cruz" and "De la Cruz", as the same name. They use a single
stored `normalized_name` — unaccented via `unaccent`, punctuation stripped,
lowercased, tokens sorted — indexed with `pg_trgm` GIN and queried by
similarity. Full-text search was rejected as the primary mechanism because it
handles single-character typos poorly and would introduce a second notion of
"the same name", which would eventually disagree with the first: a record found
by search but not flagged as a duplicate, or the reverse.

Changing the normalization is therefore a backfill, not a code change.
