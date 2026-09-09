# MICS

Multi-tenant municipal information platform: barangays maintain resident
records, municipal staff consolidate across them, one tenant per Philippine
municipality or city.

## Language

`docs/prds/MVP-PRD.md` §91 fixes the platform vocabulary — **tenant**,
**domain**, **branding**, **scope hierarchy**, **permission**, **scope**,
**feature flag**, **resident**, **audit**, **module** — and §16 fixes
**Organization** as the Clerk object, never the municipality-barangay
hierarchy. Those definitions are not restated here.

Terms below are ones the PRD leaves open.

**Resident Code**:
The human-readable, immutable identifier for a resident, unique within a
municipality (`RES-000123`). A display identity only — relationships reference
the resident's UUID.
_Avoid_: Resident number, resident ID (ambiguous with the primary key)

**Request Context**:
The tenant, actor and scope resolved once for an incoming request, and the
authority all three are read from thereafter.
_Avoid_: Session (that is Clerk's), tenant context (omits the actor)

**Duplicate Candidate**:
A pair of resident records the system believes may be the same person, with a
similarity score and the reasons behind it, awaiting a human decision.
_Avoid_: Duplicate (a candidate is not yet one), match

**Survivor**:
The resident record retained as authoritative when a duplicate candidate is
merged. The other record persists with status `MERGED`.
_Avoid_: Master, primary, winner

**Barangay**:
The smallest Philippine administrative unit, and the unit of scope within a
tenant. Barangays maintain their own resident records.
_Avoid_: Village, district, zone

**Normalized Name**:
The comparison form of a resident's name — unaccented, punctuation-free,
lowercased, tokens sorted. The single form both search and duplicate detection
compare against.
_Avoid_: Slug, canonical name, search key

**Platform Scope**:
The reach of `super_admin`: operations that belong to the platform rather than
to any one tenant (PRD §21.4). Verified against Clerk user metadata on every
call, and never satisfied by an organization permission however privileged.
_Avoid_: Global scope, admin scope (a municipal admin is an admin too),
super scope
