# UUID v7 primary keys, plus a human-readable resident code

Every table's primary key is a UUID v7: time-ordered so it indexes like a
sequence, but not enumerable, so a record id in a URL leaks neither row counts
nor another tenant's existence (§15, §79). `bigserial` was rejected for that
enumerability alone.

Residents additionally carry an immutable `resident_code` (`RES-000123`), unique
per municipality, because §43's duplicate-review UX and municipal staff both need
an identifier a person can read aloud. It is a display identity only; foreign
keys reference the UUID.
