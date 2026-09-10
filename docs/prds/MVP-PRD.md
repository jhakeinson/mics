
# Municipal Information & Consolidation System

## Product Requirements Document (PRD)

**Version:** 1.4
**Status:** MVP / Prototype Specification
**Target Platform:** Web Application
**Primary Users:** Barangay Employees, Municipal/City Employees, Municipal Administrators, System Super Administrators
**Deployment for Prototype:** Vercel
**Database:** Neon PostgreSQL
**ORM:** Drizzle ORM
**Authentication:** Clerk B2B (Organizations with custom roles)
**Feature Flags:** OpenFeature
**Frontend / Application:** Next.js + TypeScript + Tailwind CSS + shadcn/ui

---

# 1. Product Overview

The **Municipal Information & Consolidation System (MICS)** is a centralized, secure, multi-tenant web platform designed for municipalities and cities in the Philippines.

The system allows barangays to maintain their own records while authorized municipal/city personnel can access, consolidate, search, analyze, and report information across barangays within their municipality/city.

Each municipality/city operates as an independent **tenant** within the platform.

Each tenant can have its own:

* Municipality/city name
* Logo
* Favicon
* Primary and secondary colors
* Application name
* Branding
* Custom subdomain
* Custom domain
* Users
* Barangays
* Resident information
* Reports
* Configuration
* Enabled application modules/features

All tenants use the same underlying software platform while their data and configuration remain logically isolated.

---

# 2. Product Vision

MICS should become a reusable **municipal data platform**, not just a resident CRUD application.

The resident registry is the first module, but the underlying platform should support future modules such as:

* Household Registry
* Senior Citizens
* Minors
* Persons with Disabilities
* Social Welfare
* Health
* Education
* Agriculture
* Employment
* Business Registry
* Disaster Risk Management
* Community Programs

New modules should be deployable and selectively enabled without requiring separate application deployments for every municipality.

---

# 3. Problem Statement

Municipalities commonly collect information from barangays using spreadsheets, paper documents, isolated databases, messaging applications, and other disconnected systems.

This creates:

1. Fragmented information.
2. Duplicate resident records.
3. Inconsistent formats.
4. Difficult municipality-wide reporting.
5. Limited visibility into data changes.
6. Difficulty determining who changed a record.
7. Manual consolidation work.
8. Poor data quality monitoring.
9. Security and access-control challenges.
10. Difficulty expanding an existing system with new information modules.

MICS addresses these problems through a centralized, multi-tenant, role-based and auditable information platform.

---

# 4. Product Goals

## 4.1 Primary Goals

The MVP must:

* Allow municipalities/cities to operate as separate tenants.
* Allow each municipality to use its own branding.
* Support municipality-specific domains/subdomains.
* Allow barangays to register and maintain residents.
* Prevent or flag duplicate resident records.
* Allow municipal employees to view individual or consolidated barangay data.
* Allow municipal administrators to manage barangays and users.
* Automatically identify minors and senior citizens using date of birth.
* Provide dashboards and statistical summaries.
* Provide searchable and filterable resident data.
* Maintain a complete audit trail.
* Support soft deletion and restoration.
* Enforce municipality and barangay data boundaries.
* Provide a modular foundation for future municipal information modules.
* Allow application features/modules to be enabled or disabled per municipality using OpenFeature.

---

# 5. Multi-Tenant Product Model

MICS is fundamentally a **multi-tenant application**.

A tenant represents one municipality or city.

```text
MICS Platform
│
├── Municipality A
│   ├── Branding
│   ├── Domains
│   ├── Feature Flags
│   ├── Users
│   ├── Barangays
│   └── Residents
│
├── Municipality B
│   ├── Branding
│   ├── Domains
│   ├── Feature Flags
│   ├── Users
│   ├── Barangays
│   └── Residents
│
└── Municipality C
    ├── Branding
    ├── Domains
    ├── Feature Flags
    ├── Users
    ├── Barangays
    └── Residents
```

The application code is shared, but tenant data and configuration are isolated.

---

# 6. Tenant Isolation

Every tenant-owned data entity should be associated with a municipality.

Examples:

```text
users
residents
barangays
audit_logs
duplicate_candidates
reports
exports
feature_flags
settings
```

should have an appropriate:

```text
municipality_id
```

This allows the application to enforce:

> A user can access only the tenant data authorized by their role and organizational scope.

---

# 7. Custom Domain and White-Label Architecture

A municipality/city may want the system to appear as its own government information portal.

Examples:

```text
https://sanroque.mics.example
https://mis.sanroque.gov.ph
https://mis.examplecity.gov.ph
```

All of these can point to the same MICS application.

There should NOT be one application deployment per municipality by default.

Instead:

```text
One MICS Codebase
        │
        ▼
One Vercel Project
        │
        ├── Municipality A domain
        ├── Municipality B domain
        ├── Municipality C domain
        └── Platform domain
```

---

# 8. Domain Types

MICS supports three domain patterns.

## 8.1 Platform Domain

The system's primary domain.

Example:

```text
mics.example.com
```

or:

```text
mics-demo.vercel.app
```

---

## 8.2 Platform Subdomain

A municipality may receive a platform-managed subdomain.

Example:

```text
sanroque.mics.example.com
examplecity.mics.example.com
```

This is the preferred approach for the prototype.

---

## 8.3 Custom Municipality Domain

A municipality may use its own domain/subdomain.

Example:

```text
mis.sanroque.gov.ph
information.sanroque.gov.ph
mis.examplecity.gov.ph
```

The domain identifies the tenant.

---

# 9. Vercel Deployment Model

The initial prototype will be deployed as a **single Vercel project**.

Example:

```text
Vercel Project
MICS
```

Domains:

```text
mics-demo.vercel.app
sanroque.mics.example.com
examplecity.mics.example.com
mis.sanroque.gov.ph
```

All domains resolve to the same Next.js deployment.

The application determines the active municipality from the incoming hostname.

```text
Browser
   │
   ▼
https://sanroque.mics.example.com
   │
   ▼
Vercel
   │
   ▼
Next.js Application
   │
   ▼
Tenant Resolution
   │
   ▼
San Roque Municipality
```

---

# 10. Local Multi-Tenant Development

The same domain-driven architecture must work locally without requiring real domains.

Recommended local URLs:

```text
http://localhost:3000

http://sanroque.localhost:3000

http://examplecity.localhost:3000
```

The application should treat the hostname as the tenant identifier.

For example:

```text
sanroque.localhost
        ↓
San Roque tenant
```

and:

```text
examplecity.localhost
        ↓
Example City tenant
```

This allows local development and tenant-isolation testing without modifying production architecture.

---

# 11. Wildcard Subdomain Support

For the prototype, a wildcard subdomain is recommended.

Example:

```text
*.mics.example.com
```

This allows:

```text
sanroque.mics.example.com
examplecity.mics.example.com
demo-city.mics.example.com
```

to use the same Vercel application.

---

# 12. Municipality Domain Management

Maintain a dedicated domain table.

```text
municipality_domains
────────────────────────────
id
municipality_id
hostname
domain_type
is_primary
is_verified
is_active
created_at
updated_at
```

Possible domain types:

```text
PLATFORM_SUBDOMAIN
CUSTOM_DOMAIN
```

Hostname should be unique:

```text
UNIQUE(hostname)
```

---

# 13. Domain Resolution

Every incoming application request should go through tenant resolution.

```text
HTTP Request
     │
     ▼
Read Hostname
     │
     ▼
Lookup municipality_domains
     │
     ▼
Find Municipality
     │
     ▼
Create Tenant Context
     │
     ▼
Authenticate User
     │
     ▼
Verify User belongs to Tenant
     │
     ▼
Authorize Operation
     │
     ▼
Query Tenant Data
```

The same mechanism must work for:

```text
*.localhost
platform subdomains
custom domains
```

---

# 14. Tenant Resolution Security Rule

The client must never be trusted to determine the municipality.

Avoid:

```http
GET /api/residents?municipalityId=123
```

where the server trusts `municipalityId`.

Instead:

```text
Hostname
   ↓
Tenant
   ↓
Authenticated User
   ↓
User's Authorized Organization
   ↓
Permission Check
   ↓
Database Query
```

The server determines the tenant.

---

# 15. Cross-Tenant Access Prevention

A user assigned to Municipality A must not gain access to Municipality B by:

* Changing URLs
* Modifying query parameters
* Modifying request bodies
* Changing record IDs
* Calling APIs directly
* Manipulating tenant identifiers

Example:

```text
Current domain:
sanroque.mics.example.com

Current user:
San Roque employee

Requested resident:
Example City resident
```

Result:

```text
403 Forbidden
```

or an equivalent non-disclosing response.

---

# 16. Clerk Authentication Architecture

MICS uses **Clerk B2B (Organizations)**.

Clerk owns authentication, organization membership, and role assignment.
MICS owns organizational scope, data boundaries, audit, and business authorization.

One Clerk Organization represents one municipality/city.

```text
Clerk Organization  ⇄  MICS Municipality        (1:1)
```

Clerk is the source of truth for:

* User identity and session
* Organization membership
* Role assignment
* Permission definitions

MICS is the source of truth for:

* Barangay assignment (scope)
* Tenant data boundaries
* Audit history
* Feature configuration

---

## 16.1 Session Claims

Clerk issues a signed session token carrying the active organization and the
member's role and permissions. Because the token is verified server-side, a
permission check can read it without querying the database.

```text
Clerk Session
   │
   ├── user id
   ├── active organization id
   ├── organization role
   └── organization permissions
```

Claim names differ between Clerk session-token versions. Read them through the
Clerk SDK rather than parsing the raw JWT.

---

## 16.2 Mirrored Application User

Clerk cannot answer the questions MICS needs to ask: a filterable user table
(§56), an actor's role *at the time of an action* (§46), or a join against
residents.

MICS therefore mirrors membership into its own table.

```text
users
────────────────────────
id
municipality_id
barangay_id             -- MICS-owned scope, absent from Clerk
clerk_user_id
clerk_org_id
role                    -- mirrored for listing and audit
status
created_at
updated_at
```

The mirror is a **read model**. It is never the authority for a permission
check. It exists for querying, presentation, and historical accuracy.

---

## 16.3 Webhooks

Clerk webhooks keep the mirror current.

```text
user.created
user.updated
user.deleted

organization.created
organization.updated
organization.deleted

organizationMembership.created
organizationMembership.updated
organizationMembership.deleted
```

`organizationMembership.*` carries the role change the mirror records.

Membership events must be applied idempotently: webhooks may arrive out of
order or more than once.

---

## 16.4 The Role Set Is Instance-Wide

Clerk defines roles and permissions per **instance**, not per organization.

Every municipality therefore shares one role set. This matches §21, but it
means a municipality can never define a role of its own. Municipality-specific
behaviour is expressed through feature flags (§26) and scope (§22) instead.

---

## 16.5 Revocation Latency

Because permission checks read the session token, a role change takes effect
when the token refreshes rather than instantly.

Operations where that delay is unacceptable — deactivating a compromised
account, or removing export rights — must additionally check `users.status`
server-side, which is authoritative and immediate.

---

# 17. Tenant Branding

Each municipality should have customizable branding.

Minimum branding options:

* Municipality/city name
* Application name
* Logo
* Favicon
* Primary color
* Secondary color
* Accent color
* Login-page branding
* Header branding
* Footer branding

---

## 17.1 Component Library

The UI is built with **shadcn/ui** on Tailwind CSS.

shadcn/ui is not a dependency. Its CLI copies component source into the
repository, where it becomes ordinary project code that MICS owns, edits and
reviews. There is no library version to upgrade and no vendor theme to fight.

That property is why it suits this platform: white-labelling (§18) requires
changing how components resolve their colours, which a compiled component
library would not permit.

Consequences the implementation must accept:

* Generated components live in `src/components/ui` (§66) and are committed.
* Updating a component is a deliberate re-generation and diff review, not a
  package bump.
* The primitives underneath are Radix, so keyboard and screen-reader
  behaviour comes from the primitive rather than from bespoke markup.

---

## 17.2 Branding Maps to Design Tokens

shadcn/ui resolves every colour through CSS custom properties — `--primary`,
`--secondary`, `--accent`, `--background`, `--foreground` and their pairs.

Tenant branding is therefore not a styling exception. It is the token values:

```text
municipality_branding.primary_color
            ↓
        --primary
            ↓
   every shadcn component
```

Three requirements follow from that mapping.

**Foreground pairing.** Each token has a paired `--primary-foreground` that
must contrast with it. A municipality choosing a pale primary makes white
button text unreadable. The paired value must be derived from the chosen
colour's luminance, or stored alongside it and validated — never assumed.

**Colour space.** Tailwind 4 and current shadcn themes express tokens in
`oklch`. Branding is captured from administrators as hex (§19). Conversion
belongs in one place, applied when tokens are emitted.

**Validated injection only.** Token values reach the browser inside a style
declaration. Only values that have passed strict colour validation may be
emitted, for the same reason the client is not trusted to name its tenant
(§14). A branding field is administrator-supplied text and must never reach a
stylesheet unvalidated.

---

# 18. White-Label Experience

A municipality should experience the application as its own system.

Example:

```text
┌───────────────────────────────────────┐
│ [SAN ROQUE LOGO]                      │
│                                       │
│ MUNICIPALITY OF SAN ROQUE             │
│ Municipal Information System          │
│                                       │
│              Dashboard                │
└───────────────────────────────────────┘
```

Another tenant can display its own branding using the same codebase.

---

# 19. Municipality Domain and Branding Data

Core municipality table:

```text
municipalities
────────────────────────
id
name
province
region
psgc_code
status
created_at
updated_at
```

Branding table:

```text
municipality_branding
────────────────────────
id
municipality_id

app_name
logo_url
favicon_url

primary_color
secondary_color
accent_color

header_text
footer_text

created_at
updated_at
```

Domain table:

```text
municipality_domains
────────────────────────
id
municipality_id
hostname
domain_type
is_primary
is_verified
is_active
verified_at
created_at
updated_at
```

---

# 20. Authentication / Domain Interaction

The hostname resolves the tenant. The Clerk session carries an active
organization. The two must agree before any tenant data is queried.

```text
Hostname → Municipality
                │
                ▼
   active organization == municipality?
                │
        ┌───────┴────────┐
       yes               no
        │                │
     proceed      reject or re-scope
```

Example:

```text
User's active organization:
Municipality A

User visits:
municipality-b.mics.example.com
```

The application must not serve Municipality B data.

---

## 20.1 Multi-Organization Users

A user may belong to more than one organization — a regional consultant, or
staff who transferred between municipalities.

If the hostname's municipality is one the user belongs to, the application may
switch the active organization to match the hostname. If it is not, the request
is rejected under §15.

The hostname is always the authority. The active organization is reconciled to
the hostname, never the reverse.

---

## 20.2 Platform Domain

On the platform domain (§8.1) there is no tenant, and a user may legitimately
have no active organization. Such a request sees platform branding or a
tenant-selection experience (§65).

Only `super_admin` may perform operations there.

---

# 21. Roles

## 21.1 Platform Role

```text
super_admin
```

`super_admin` is **not** a Clerk organization role. It is platform-level,
existing outside any single tenant because it operates across tenants: it
creates, edits and updates municipalities (§57) and controls
platform-level feature flags (§36).

It is granted through Clerk user metadata rather than organization membership,
and must be verified server-side on every platform-scoped operation.

---

## 21.2 Organization Roles

Defined once as Clerk custom roles, shared by every municipality (§16.4):

```text
org:municipal_admin
org:municipal_employee
org:barangay_admin
org:barangay_employee
```

---

## 21.3 Organization Permissions

Permissions are Clerk custom permissions and use Clerk's required key format,
`org:<resource>:<action>`.

```text
org:resident:read
org:resident:create
org:resident:update
org:resident:archive
org:resident:restore

org:barangay:read
org:barangay:create
org:barangay:update

org:user:read
org:user:invite
org:user:update
org:user:deactivate

org:audit:read
org:report:read
org:report:export

org:branding:read
org:branding:update

org:domain:read
org:domain:create
org:domain:verify
org:domain:update
org:domain:remove

org:duplicate:read
org:duplicate:review
org:duplicate:merge

org:feature_flag:read
org:feature_flag:update

org:setting:read
org:setting:update
```

Note `org:user:invite` rather than a create permission: users join through
Clerk organization invitations, not application-native user creation (§56).

`org:setting:*` governs the tenant's own configuration rows (§58's
`system_settings`) — §40's classification thresholds first among them. Reading
is separate from writing because a municipal employee consolidating across
barangays has to be able to see the threshold that produced a Senior
classification without being able to move it (ADR-0021).

---

## 21.4 Platform Permissions

Checked against `super_admin`, not against organization claims:

```text
municipality.read
municipality.create
municipality.update
municipality.archive
municipality.user.invite

platform.feature_flag.read
platform.feature_flag.update
```

A permission carried in an organization token can never authorize a
platform-scoped operation.

---

# 22. Role and Data Scope

Permissions operate together with organizational scope.

Example:

```text
Permission:
org:resident:update

Scope:
barangay

Barangay:
Barangay 12
```

The user can update Barangay 12 residents but not Barangay 13 residents.

---

## 22.1 Scope Is Not in Clerk

Clerk carries the role. It does not carry the barangay.

```text
Clerk session   →  role = org:barangay_employee
MICS users row  →  barangay_id = Barangay 12
```

The permission check answers *may this user update residents at all*. The
scope check answers *which residents*. Both must pass, and the second is always
a server-side query against `users.barangay_id` (§61).

---

# 23. Feature Management and OpenFeature

MICS will use **OpenFeature** as the application-level abstraction for feature flags.

OpenFeature is not itself the feature-flag storage system.

For the initial architecture, MICS will provide a custom OpenFeature provider backed by the existing Neon PostgreSQL database through Drizzle ORM.

Architecture:

```text
Next.js
   │
   ▼
OpenFeature SDK
   │
   ▼
MICS OpenFeature Provider
   │
   ▼
Drizzle ORM
   │
   ▼
Neon PostgreSQL
```

No separate feature-flag backend is required for the MVP.

---

# 24. Why OpenFeature

Using OpenFeature provides a standard feature-flag API while keeping the storage/provider implementation under MICS's control.

The application can later migrate the provider to an external feature-flag platform without rewriting feature-flag usage throughout the application.

Potential future providers include external services such as:

* LaunchDarkly
* Flagsmith
* Unleash
* ConfigCat
* Another OpenFeature-compatible provider

The application should depend on OpenFeature APIs rather than directly coupling feature checks to the underlying storage implementation.

---

# 25. Feature Flag Use Cases

Feature flags should be used for:

* Enabling new modules
* Beta functionality
* Municipality-specific features
* Gradual rollouts
* Emergency feature disabling
* Experimental UI
* New reporting systems
* New resident-registration workflows
* Migration between implementations

Examples:

```text
household_registry
advanced_reports
new_resident_form
bulk_import
new_dashboard
notifications
```

---

# 26. Municipality-Specific Feature Flags

Features can be enabled independently per municipality.

Example:

| Municipality | Feature            | State |
| ------------ | ------------------ | ----: |
| San Roque    | household_registry |    ON |
| San Roque    | advanced_reports   |    ON |
| Example City | household_registry |   OFF |
| Example City | advanced_reports   |   OFF |

This allows gradual rollout.

```text
One application
       │
       ├── San Roque → Household module enabled
       ├── City A → Household module disabled
       └── City B → Household module in beta
```

---

# 27. Role-Aware Feature Flags

Feature evaluation may consider:

* Municipality
* Role
* User
* Environment
* Other non-sensitive application context

Example:

```text
household_registry
```

could be:

```text
Municipal Admin → ON
Municipal Employee → ON
Barangay Admin → OFF
Barangay Employee → OFF
```

This allows development and controlled release of administrative functionality.

---

# 28. Feature Flag Database Model

A conceptual schema:

```text
feature_flags
──────────────────────────────
id
key
municipality_id
environment
enabled
config
created_at
updated_at
```

`config` can be PostgreSQL JSONB for feature-specific configuration.

Example:

```json
{
  "defaultView": "table",
  "maxImportRows": 5000
}
```

A unique constraint should prevent ambiguous flag definitions, for example:

```text
UNIQUE(
  municipality_id,
  environment,
  key
)
```

depending on the final feature-flag inheritance design.

---

# 29. Global vs Municipality Feature Flags

The platform should support both global and municipality-specific defaults.

Conceptually:

```text
Global default
      ↓
Municipality override
      ↓
Optional role/user targeting
```

Example:

```text
Global:
household_registry = OFF

San Roque:
household_registry = ON
```

This is useful for controlled releases.

---

# 30. OpenFeature Evaluation Context

A feature evaluation context should contain only information necessary for
targeting.

Example:

```ts
{
  targetingKey: user.id,
  municipalityId: tenant.id,
  role: user.role,
  environment: "development"
}
```

The provider uses that context to resolve the flag.

Each value has exactly one trustworthy origin:

```text
targetingKey     ← Clerk session (user id)
municipalityId   ← hostname-resolved tenant (§13), never the client
role             ← Clerk organization claims (§16.1)
environment      ← server configuration
```

Building the context from a client-supplied value would let a user retarget
their own flag evaluation.

---

# 31. Server-Side Feature Flag Evaluation

Important business rules should use server-side evaluation.

Examples:

* Can this municipality access Household Registry?
* Can this user use bulk import?
* Should the new resident workflow be active?
* Is a module available in this tenant?

Conceptually:

```text
Next.js Server
      ↓
OpenFeature
      ↓
Provider
      ↓
Feature Configuration
```

Server-side evaluation is authoritative.

---

# 32. Client-Side Feature Flag Evaluation

Client-side feature flags may be used for presentation and UX.

Examples:

```text
Show new dashboard
Show beta button
Display experimental table
```

Only the necessary evaluated values should be provided to the browser.

The browser must NOT be trusted to enforce authorization.

For example, this is insufficient:

```tsx
{canDelete && <DeleteButton />}
```

The server must still verify `resident.delete` permission.

Feature flags control product behavior; they do not replace authorization.

---

# 33. OpenFeature and Authorization

OpenFeature must not be used as the primary authorization mechanism.

Correct:

```text
Authentication
       ↓
Authorization
       ↓
Feature Availability
       ↓
Business Logic
```

Not:

```text
Feature flag = true
       ↓
User is authorized
```

A municipal employee might have a feature visible but still have read-only permissions.

---

# 34. Feature Flag Caching

A database-backed feature-flag provider must avoid making a PostgreSQL query for every feature evaluation.

The MVP should implement an appropriate cache.

Conceptually:

```text
OpenFeature
     ↓
Provider
     ↓
Cache
     ↓
Neon
```

Possible strategies:

* Request-level caching
* In-memory process cache
* Time-based TTL cache
* Explicit invalidation when flags are changed

The exact strategy should account for Vercel's execution model.

The system should prioritize correctness for authorization-adjacent business behavior while avoiding unnecessary database load.

---

# 35. Feature Flag Cache Requirements

The cache should:

* Have a bounded TTL.
* Avoid unbounded memory growth.
* Handle stale values predictably.
* Fail safely when the database is unavailable.
* Provide observability for cache hits/misses.
* Never bypass authorization.

For critical functionality, feature-flag failure behavior must be explicitly defined.

For example:

```text
Unknown critical flag
        ↓
Safe default
```

The safe default will normally be `false` for features that should not accidentally activate.

---

# 36. Feature Flag Administration

Super Admin should be able to:

* View feature flags
* Enable/disable platform features
* Configure municipality overrides
* View rollout status

Municipal Admin may optionally be allowed to control selected municipality-level features.

Not all flags should be exposed to municipal administrators.

System-level flags should remain platform controlled.

---

# 37. Audit Feature-Flag Changes

Feature flag changes must be audited.

Example:

```text
Action:
FEATURE_FLAG_UPDATED

Actor:
Super Admin

Municipality:
San Roque

Feature:
household_registry

Before:
OFF

After:
ON

Timestamp:
2026-09-07 20:00
```

Audit events:

```text
FEATURE_FLAG_CREATED
FEATURE_FLAG_UPDATED
FEATURE_FLAG_ENABLED
FEATURE_FLAG_DISABLED
FEATURE_FLAG_DELETED
```

---

# 38. Resident Registry

The first business module is the **Resident Registry**.

It allows barangays to register and maintain residents.

The MVP's primary demographic objective is identifying:

* Minors
* Adults
* Senior citizens

---

# 39. Resident Data

Resident information should include:

## Identity

* Resident ID
* First name
* Middle name
* Last name
* Suffix
* Date of birth
* Sex
* Civil status
* Citizenship

## Address

* Municipality
* Barangay
* Purok/Sitio
* House number
* Street
* Additional address information

## Contact

Optional:

* Mobile number
* Email

## System Data

* Municipality
* Barangay
* Status
* Created by
* Created at
* Updated by
* Updated at
* Deleted by
* Deleted at
* Deletion reason

---

# 40. Derived Resident Classification

The system automatically derives:

* Age
* Age group
* Minor status
* Senior citizen status

Default rules:

```text
Age < 18
→ Minor

Age 18–59
→ Adult

Age >= 60
→ Senior Citizen
```

These thresholds should be configurable.

The user should not manually enter classification flags.

---

# 41. Duplicate Prevention

Duplicate prevention is a core MVP feature.

The system should combine:

* Database constraints
* Data normalization
* Exact matching
* Similarity matching
* Duplicate review

---

# 42. Duplicate Detection Signals

Potential matching signals:

### Strong

* Normalized full name
* Date of birth
* Barangay

### Supporting

* Sex
* Address
* House number
* Purok
* Mobile number
* Middle name

The system should assign a similarity score and explain the reasons for a match.

---

# 43. Duplicate UX

The system should assist rather than blindly reject.

```text
Possible duplicate resident

Juan Dela Cruz
Date of Birth: January 15, 1990
Barangay: San Roque

Existing record:
RES-000123

[View Existing Record]

[This Is A Different Person]

[Cancel]
```

---

# 44. Duplicate Review

Authorized users can mark candidates as:

```text
PENDING
CONFIRMED_DUPLICATE
NOT_DUPLICATE
MERGED
```

Where two records are confirmed to be the same person, the system should support a controlled merge operation.

The merge operation must be fully audited.

Original records must remain historically traceable.

---

# 45. Resident Creation Workflow

```text
Select / Resolve Tenant
        ↓
Determine User Scope
        ↓
Display Resident Form
        ↓
Validate Input
        ↓
Normalize Data
        ↓
Run Duplicate Detection
        ↓
Show Possible Matches
        ↓
User Confirms
        ↓
Create Resident
        ↓
Create Audit Entry
```

---

# 46. Audit Trail

Every important system mutation must generate an audit event.

Audit events should capture:

* Event ID
* Timestamp
* Actor/user ID
* Actor role
* Municipality
* Barangay
* Entity type
* Entity ID
* Action
* Previous values
* New values
* Changed fields
* Request/correlation ID
* IP address where appropriate
* User agent where appropriate

Audit records must be append-only through normal application interfaces.

---

# 47. Deletion Strategy

Resident records should use soft deletion.

```text
deleted_at
deleted_by
deletion_reason
```

Status becomes:

```text
ARCHIVED
```

Authorized users may restore records.

---

# 48. Dashboard

Municipality dashboard:

```text
Total Residents
125,430

Barangays
24

Minors
32,120

Adults
82,400

Senior Citizens
10,910
```

Additional metrics:

* Population by barangay
* Population by age group
* Population by sex
* Population by civil status
* New registrations
* Recently updated records
* Archived records
* Potential duplicates
* Data quality issues

Feature-flagged dashboard widgets may be enabled progressively.

---

# 49. Barangay Dashboard

Barangay users see only their barangay.

```text
Barangay San Roque

Total Residents     5,230
Minors              1,340
Adults              3,410
Senior Citizens       480
```

Potential charts:

* Population by age group
* Population by sex
* Population by civil status
* Population by purok
* Population trend

---

# 50. Resident Table

Required capabilities:

* Pagination
* Search
* Sorting
* Filtering
* Column visibility
* Appropriate exports

Suggested columns:

| Name           | DOB        | Age | Sex | Barangay  | Classification | Status |
| -------------- | ---------- | --: | --- | --------- | -------------- | ------ |
| Juan Dela Cruz | 1990-01-15 |  36 | M   | San Roque | Adult          | Active |
| Maria Santos   | 1957-06-12 |  69 | F   | San Roque | Senior         | Active |
| Pedro Cruz     | 2012-02-10 |  14 | M   | San Roque | Minor          | Active |

---

## 50.1 Table Implementation

shadcn/ui provides a `Table` primitive for presentation and documents a data
table *recipe* built on TanStack Table. It does not provide a finished data
grid, so the behaviour above is MICS's to implement.

The important constraint is that §82 requires **server-side** pagination, and
TanStack Table defaults to paginating client-side over an in-memory row set.
Pagination, sorting and filtering must all run in manual mode, with state
carried in the URL so a filtered view is shareable and survives a reload.

```text
URL search params
      ↓
server component reads page / sort / filters
      ↓
tenant-aware query (§61) with LIMIT and OFFSET
      ↓
one page of rows + a total count
      ↓
TanStack Table in manual mode
      ↓
shadcn Table markup
```

Column visibility is client state and may stay in the browser. The row set
must not: a barangay user's restriction to their own barangay (§52) is
enforced by the query, never by hiding rows the client already received.

---

# 51. Search

Search fields:

* Resident ID
* First name
* Middle name
* Last name
* Full name
* Date of birth
* Barangay
* Address
* Mobile number where permitted

Search should handle reasonable formatting differences.

---

# 52. Filters

Filters:

* Barangay
* Age group
* Minor
* Senior citizen
* Sex
* Civil status
* Registration date
* Updated date
* Active/archived
* Duplicate status

Municipal users can use municipality-wide filters.

Barangay users are automatically restricted to their barangay.

---

# 53. Reporting

Required MVP reports:

1. Residents by barangay
2. Minors by barangay
3. Senior citizens by barangay
4. Residents by age group
5. Residents by sex
6. Residents by civil status
7. Recently registered residents
8. Recently modified residents
9. Potential duplicate residents
10. Data-quality issues

---

# 54. Export

Authorized users may export filtered resident data.

Initial format:

```text
CSV
```

Future formats:

```text
Excel
PDF
Government-specific formats
```

Exports should be audited.

---

# 55. Barangay Management

Municipal administrators can manage barangays.

```text
barangays
────────────────────────
id
municipality_id
name
psgc_code
status
address
contact_information
created_at
updated_at
```

Barangay names are not sufficient as global identifiers.

---

# 56. User Management

Municipal administrators have a user management screen.

Example:

| User         | Role               | Barangay     | Status |
| ------------ | ------------------ | ------------ | ------ |
| Juan Santos  | Municipal Admin    | Municipality | Active |
| Maria Cruz   | Municipal Employee | Municipality | Active |
| Pedro Garcia | Barangay Admin     | San Roque    | Active |
| Ana Reyes    | Barangay Employee  | San Roque    | Active |

The screen reads from the mirrored `users` table (§16.2), because filtering,
sorting and pagination over Clerk's API is impractical at this scale.

Actions:

* Invite
* Update
* Activate
* Deactivate
* Assign role
* Assign barangay
* Review scope

---

## 56.1 Invitation Instead of Creation

Users are not created by MICS. A municipal administrator issues a **Clerk
organization invitation**; the invitee sets their own credentials.

```text
Municipal Admin
       ↓
org:user:invite
       ↓
Clerk organization invitation
       ↓
Invitee accepts, sets credentials
       ↓
organizationMembership.created webhook
       ↓
MICS users row created
       ↓
Municipal Admin assigns barangay
```

Two consequences follow.

A newly accepted member exists with a role but **no barangay**. Until a
barangay is assigned, a barangay-scoped role has empty scope and must resolve
to no access rather than to all access.

Role assignment happens in Clerk; barangay assignment happens in MICS. The
management screen should present both as one operation even though two systems
are written.

---

## 56.2 Deactivation

Deactivation sets `users.status` in MICS and revokes the Clerk organization
membership.

MICS `status` is checked server-side on every request, so it takes effect
immediately, ahead of session-token refresh (§16.5).

---

# 57. Municipality Management

Super Admin can create, edit and update municipalities/cities
(`municipality.create`, `municipality.update` — §21.4).

Creating a municipality provisions both records: the MICS `municipalities` row
and its Clerk Organization (§16). Neither is usable alone, so the two must be
created together and reconciled if either fails.

Municipality information:

```text
id
name
province
region
psgc_code
status
created_at
updated_at
```

The tenant identity must be independent of its branding, name, slug, or domain.

---

# 58. Recommended Database Model

Core tables:

```text
municipalities
municipality_domains
municipality_branding

barangays

users

residents

duplicate_candidates

audit_logs

feature_flags

system_settings
```

Clerk owns roles and permissions (§21), so there are no `roles`,
`permissions`, or `role_permissions` tables. `users` mirrors the Clerk
membership and adds the barangay scope Clerk cannot express (§16.2).

Future tables:

```text
households
household_members
puroks
documents
attachments
data_imports
exports
notifications
modules
```

---

# 59. Resident Table

Conceptually:

```text
residents
────────────────────────
id

municipality_id
barangay_id

first_name
middle_name
last_name
suffix

date_of_birth
sex
civil_status
citizenship

normalized_name
normalized_dob
normalized_phone

mobile_number
email

status

created_at
created_by

updated_at
updated_by

deleted_at
deleted_by
deletion_reason
```

---

# 60. Tenant-Aware Unique Constraints

Unique constraints should account for municipality scope.

Barangay names:

```text
UNIQUE(municipality_id, name)
```

Domain hostname:

```text
UNIQUE(hostname)
```

Resident identifiers should be immutable and globally unique.

Business-specific resident matching must not assume names are unique.

---

# 61. Tenant-Aware Queries

All application queries must account for tenant context.

Conceptually:

```ts
db
  .select()
  .from(residents)
  .where(
    and(
      eq(residents.municipalityId, tenant.id),
      isNull(residents.deletedAt)
    )
  );
```

Barangay-specific operations additionally filter by:

```text
barangay_id
```

---

# 62. API Architecture

Potential APIs:

```text
/api/residents
/api/barangays
/api/municipalities
/api/users
/api/domains
/api/branding
/api/duplicates
/api/audit-logs
/api/reports
/api/exports
/api/feature-flags
```

Every API endpoint must perform:

```text
Authentication
       ↓
Tenant Resolution
       ↓
Authorization
       ↓
Validation
       ↓
Business Logic
       ↓
Database Operation
```

---

# 63. Server-Side Security Boundary

Frontend visibility is not a security mechanism.

Hiding:

```text
[Delete]
```

from a municipal employee is a UX behavior.

The server must separately reject:

```http
DELETE /api/residents/123
```

when the user lacks the required permission.

The same principle applies to feature flags.

---

# 64. Branding Resolution

```text
Hostname
   ↓
Municipality
   ↓
Municipality Branding
   ↓
Next.js Layout
```

The UI dynamically renders:

```tsx
<Logo src={branding.logoUrl} />
<h1>{branding.appName}</h1>
```

Colours should be exposed using controlled CSS variables/theme configuration.

---

## 64.1 Emitting Tenant Tokens

Because shadcn components read their colours from CSS variables (§17.2), the
tenant's palette is applied by overriding those variables once, on the element
wrapping the application, rather than by theming components individually.

```text
Tenant resolved on the server
            ↓
validated colours converted to the token colour space
            ↓
custom properties set on the layout's root element
            ↓
components inherit them with no per-component work
```

This must happen during server rendering. Applying the palette after hydration
produces a visible flash of the default theme, which on a white-labelled
government portal reads as the wrong municipality's branding.

The default token values remain the platform theme, so a municipality with no
branding row renders correctly rather than unstyled.

---

# 65. Login Experience

The login page should be tenant-aware.

For:

```text
https://mis.sanroque.gov.ph
```

display San Roque branding.

For:

```text
https://mis.examplecity.gov.ph
```

display Example City branding.

A generic platform domain may display platform branding or provide a tenant-selection experience.

---

# 66. Project Structure

Recommended:

```text
src/
├── app/
│   ├── (auth)/
│   ├── (platform)/
│   ├── (dashboard)/
│   │   ├── dashboard/
│   │   ├── residents/
│   │   ├── barangays/
│   │   ├── users/
│   │   ├── reports/
│   │   ├── audit/
│   │   └── settings/
│   │
│   └── api/
│       ├── residents/
│       ├── barangays/
│       ├── users/
│       ├── domains/
│       ├── branding/
│       ├── feature-flags/
│       ├── reports/
│       └── audit/
│
├── modules/
│   ├── auth/
│   ├── authorization/
│   ├── tenants/
│   ├── municipalities/
│   ├── domains/
│   ├── branding/
│   ├── feature-flags/
│   ├── barangays/
│   ├── users/
│   ├── residents/
│   ├── duplicates/
│   ├── audit/
│   └── reports/
│
├── db/
│   ├── schema/
│   ├── migrations/
│   └── client.ts
│
├── components/
│   ├── ui/                  # shadcn/ui generated, committed, owned (§17.1)
│   ├── forms/
│   ├── tables/
│   ├── dashboard/
│   └── branding/
│
├── lib/
│   ├── tenant/
│   ├── auth/
│   ├── authorization/
│   ├── feature-flags/
│   ├── validation/
│   ├── logging/
│   └── utils/
│
└── tests/
    ├── unit/
    ├── integration/
    └── e2e/
```

---

# 67. Tenant Resolver Module

Tenant resolution should be centralized.

Responsibility:

```text
Tenant Resolver
```

Input:

```text
hostname
```

Output:

```text
TenantContext
```

Conceptually:

```ts
type TenantContext = {
  municipalityId: string;
  municipality: Municipality;
  branding: MunicipalityBranding;
  domain: MunicipalityDomain;
};
```

Feature evaluation can then consume `TenantContext`.

---

# 68. Feature Flag Provider Module

The OpenFeature integration should also be centralized.

Conceptually:

```text
modules/feature-flags/

  feature-flags.types.ts
  feature-flags.provider.ts
  feature-flags.service.ts
  feature-flags.repository.ts
  feature-flags.cache.ts
  feature-flags.permissions.ts
```

Application modules should use:

```text
OpenFeature client
```

rather than querying `feature_flags` directly.

This prevents business modules from becoming coupled to the storage implementation.

---

# 69. Feature Flag Evaluation Flow

Example:

```text
Application Feature Check
        ↓
OpenFeature Client
        ↓
MICS Provider
        ↓
Cache
        ↓
Drizzle
        ↓
Neon
        ↓
Feature Configuration
        ↓
Evaluation Result
```

Example:

```text
"household_registry"
        ↓
Tenant = San Roque
Role = municipal_admin
        ↓
TRUE
```

---

# 70. Domain-Aware Middleware

Next.js middleware or an equivalent request-layer mechanism may be used for:

* Hostname extraction
* Domain normalization
* Tenant lookup
* Tenant-aware routing
* Authentication routing

However, sensitive authorization and database access must still be enforced server-side.

---

# 71. Data Import

A future MVP+ feature should support CSV/Excel import.

Workflow:

```text
Upload
   ↓
Validate columns
   ↓
Preview
   ↓
Normalize
   ↓
Duplicate detection
   ↓
Show errors
   ↓
Confirm
   ↓
Import
   ↓
Audit
```

Feature flags may control access to the import functionality.

---

# 72. Data Quality Dashboard

Future metrics:

```text
Completeness
Duplicate rate
Missing DOB
Invalid records
Missing address information
Potential duplicate records
```

---

# 73. Privacy and Security

Because the system processes resident information, it should be designed in alignment with applicable Philippine privacy and information-security requirements.

The platform should support:

* Least-privilege access
* Tenant isolation
* Role-based access
* Data minimization
* Secure authentication
* Auditability
* Controlled exports
* Retention policies
* Secure backups
* Secure deletion where required

A formal privacy/legal review should be performed before production deployment.

---

# 74. Backup and Recovery

Production infrastructure must provide:

* Automated database backups
* Point-in-time recovery where available
* Recovery procedures
* Tested restoration process

Backups should be treated as sensitive resident information.

---

# 75. Future Household Module

The resident registry should eventually support household relationships.

```text
Household
   │
   ├── Resident A
   ├── Resident B
   ├── Resident C
   └── Resident D
```

---

# 76. Future Modules

MICS should eventually support:

```text
Resident Registry
Household Registry
Senior Citizens
Minors
PWD
Health
Social Welfare
Education
Agriculture
Business
Employment
Infrastructure
Disaster Risk Management
Community Programs
```

Each module inherits the platform's:

* Tenant scope
* Authentication
* Authorization
* Audit
* Reporting
* Branding
* Domain infrastructure
* Feature-flag infrastructure
* Resident identity where appropriate

---

# 77. Dashboard Extensibility

Dashboards should support reusable widgets.

```text
Dashboard
 ├── PopulationWidget
 ├── MinorWidget
 ├── SeniorCitizenWidget
 ├── BarangayPopulationWidget
 └── DataQualityWidget
```

A feature flag may determine whether a widget is enabled for a tenant.

---

# 78. Testing Strategy

## Unit Tests

Test:

```text
calculateAge()
getAgeClassification()
normalizeName()
calculateDuplicateScore()
tenant resolution
permission checks
domain normalization
feature flag evaluation
feature flag targeting
feature flag fallback behavior
```

## Integration Tests

Test:

```text
Create resident
Update resident
Archive resident
Restore resident
Duplicate detection
Audit creation
Tenant resolution
Domain lookup
Branding lookup
Feature flag lookup
Feature flag overrides
```

## Authorization Tests

Critical cases:

```text
Barangay 1 user → Barangay 1 resident ✓
Barangay 1 user → Barangay 2 resident ✗

Municipal employee → municipality residents ✓
Municipal employee → modify resident ✗

Municipal admin → manage users ✓

Municipality A user → Municipality B domain ✗
Municipality A user → Municipality B API data ✗
```

Clerk B2B adds these cases:

```text
Active organization ≠ hostname municipality → ✗

Multi-org user on a hostname they belong to     → re-scoped ✓
Multi-org user on a hostname they do not        → ✗

No active organization on a tenant hostname → ✗

Organization member on a platform-scoped route  → ✗
super_admin on a platform-scoped route          → ✓

Barangay-scoped role with no barangay assigned → no access, not all access

Deactivated in MICS, session token still valid → ✗

Forged or stale organization claim → ✗
```

## Feature Flag Tests

Examples:

```text
Feature OFF → module inaccessible

Feature ON → authorized users can access module

Feature ON + unauthorized role → authorization still denies access

Unknown flag → safe default

Temporary database failure → provider returns defined safe fallback

Municipality A → feature ON
Municipality B → feature OFF
```

## E2E Tests

Browser automation should cover:

```text
Tenant domain
Login
Tenant branding
Resident registration
Duplicate warning
Resident editing
Search
Filtering
Dashboard
Feature-enabled module
Feature-disabled module
User management
Audit history
```

---

# 79. Critical Security Test: Tenant Isolation

Example:

```text
User:
Municipality A

Domain:
municipality-a.mics.example.com

Request:
GET /api/residents/resident-from-municipality-b
```

Result:

```text
403 Forbidden
```

or an equivalent non-disclosing response.

---

# 80. Critical Security Test: Hostname Manipulation

Test attempts to:

* Spoof hostname headers
* Change query parameters
* Change record IDs
* Change municipality IDs
* Call APIs directly
* Use another municipality's routes

Tenant resolution and authorization must remain secure.

---

# 81. Critical Security Test: Feature Flag Manipulation

A user must not be able to activate restricted functionality merely by changing browser state.

For example:

```text
LocalStorage:
household_registry = true
```

must not grant access.

The server must determine whether the feature is available.

---

# 82. Performance Requirements

The MVP should be designed for:

* Tens of thousands of residents
* Hundreds of thousands of residents
* Multiple barangays
* Multiple simultaneous users
* Large searchable datasets

Resident tables must use server-side pagination.

Feature-flag evaluation should use caching to avoid unnecessary database queries.

---

# 83. Database Indexing

Important indexes should include:

```text
municipality_id
barangay_id
date_of_birth
last_name
normalized_name
status
created_at
updated_at
hostname
feature_flags.key
feature_flags.municipality_id
```

Potential composite indexes:

```text
(municipality_id, barangay_id)
(municipality_id, date_of_birth)
(barangay_id, date_of_birth)
(municipality_id, status)
(municipality_id, environment, key)
```

Final indexing should be validated with production-like data and PostgreSQL query plans.

---

# 84. Transaction Requirements

Important mutations should be atomic.

Example:

```text
BEGIN

Create resident

Create audit entry

Create duplicate candidates

COMMIT
```

A feature-flag mutation should similarly record the configuration change and audit event consistently.

---

# 85. Error Handling

Errors should be understandable to users.

Example:

```text
We couldn't save this resident.

Please try again. If the problem continues, contact your system administrator.
```

Technical details should be logged server-side.

Feature-flag provider errors should have explicit safe fallback behavior.

---

# 86. Observability

Production logging should include:

* Application errors
* Failed operations
* API latency
* Database errors
* Import failures
* Duplicate detection errors
* Tenant-resolution failures
* Domain verification failures
* Feature-flag evaluation errors
* Feature-flag cache hit/miss metrics

Each request should ideally have a correlation ID.

---

# 87. Recommended Development Phases

## Phase 1 — Platform Foundation

* Next.js
* TypeScript
* Tailwind CSS
* shadcn/ui initialised, base components generated
* Clerk
* Neon
* Drizzle
* Database migrations
* Error handling
* Logging

## Phase 2 — Multi-Tenant Foundation

* Municipality entity
* Tenant context
* Domain table
* Hostname resolution
* Platform subdomains
* Local `.localhost` tenant development
* Tenant isolation
* Tenant-aware authorization

## Phase 3 — Branding

* Municipality branding model
* Dynamic logo
* Branding mapped onto shadcn design tokens (§17.2)
* Server-rendered token emission, no theme flash (§64.1)
* Colour validation and foreground-contrast pairing
* Dynamic application name
* Favicon
* Tenant-aware login

## Phase 4 — Feature Flag Foundation

* OpenFeature SDK
* Custom MICS provider
* Feature flag database schema
* Drizzle provider integration
* Tenant-aware feature evaluation
* Role-aware evaluation
* Feature flag caching
* Feature flag audit logs
* Administrative feature-flag management

## Phase 5 — Scope Hierarchy

* Clerk custom roles and permissions configured on the instance
* One Clerk Organization per municipality
* Membership webhooks and the `users` mirror
* Active-organization / hostname reconciliation
* Organization invitations
* Barangays
* Barangay scope assignment

## Phase 6 — Resident Registry

* Resident schema
* Registration
* Editing
* Search
* Filtering
* Pagination
* Resident detail

## Phase 7 — Data Quality

* Normalization
* Duplicate detection
* Duplicate review
* Soft deletion
* Restore

## Phase 8 — Audit

* Audit infrastructure
* Change history
* Audit UI
* Administrative audit viewer

## Phase 9 — Dashboard

* Barangay dashboard
* Municipality dashboard
* Population metrics
* Minor metrics
* Senior metrics

## Phase 10 — Reports

* Reports
* CSV export
* Export auditing

## Phase 11 — Custom Domains

* Domain registration
* Domain verification
* Domain activation
* Custom municipality DNS
* Production domain onboarding

## Phase 12 — Hardening

* Security testing
* Tenant-isolation testing
* Feature-flag testing
* Performance testing
* Database optimization
* Backup testing
* Production deployment

---

# 88. MVP Feature-Flag Scope

The initial MVP should keep feature flags intentionally simple.

Recommended first flags:

```text
resident_registry
advanced_reports
bulk_import
new_dashboard
household_registry
```

Example:

```text
resident_registry = ON
advanced_reports = ON
bulk_import = OFF
new_dashboard = OFF
household_registry = OFF
```

The resident registry should normally be considered a core capability rather than something ordinary users can disable, unless the platform's operational model specifically requires it.

---

# 89. MVP Definition of Done

The MVP is complete when:

### Authentication

* Clerk authentication works.
* Users are mapped to application users.
* Roles are enforced.
* One Clerk Organization exists per municipality.
* The active organization is reconciled against the hostname.
* Membership webhooks keep the `users` mirror current.
* Organization invitations provision users end to end.
* Barangay scope is assignable and enforced.
* `super_admin` operates across tenants without an organization.
* MICS `status` revokes access ahead of token refresh.

### Multi-Tenancy

* Multiple municipalities can coexist.
* Each municipality has isolated data.
* Tenant is resolved from hostname.
* Local `.localhost` tenant domains work.
* Cross-tenant access is blocked.

### Branding

* Municipality name is dynamic.
* Logo is dynamic.
* Colors are dynamic.
* Application name is dynamic.
* Branding changes do not require code changes.
* Tenant colours drive the shadcn design tokens.
* Token values are validated before reaching a stylesheet.
* Foreground colours stay readable against tenant-chosen backgrounds.
* No default-theme flash before tenant branding applies.

### Domains

* Platform subdomain works.
* Wildcard tenant subdomains work.
* Domain records exist in the database.
* Custom domains can be associated with tenants.
* Domain verification architecture is defined.

### Feature Flags

* OpenFeature is integrated.
* Custom MICS provider works.
* Flags can be stored in Neon.
* Municipality-specific overrides work.
* Role-aware evaluation works where required.
* Feature evaluation is cached.
* Feature-flag changes are audited.
* Feature flags do not replace authorization.
* Feature-flag failure has defined safe behavior.

### Resident Registry

* Barangays can register residents.
* Residents can be edited.
* Residents can be archived.
* Authorized users can restore residents.
* Search/filtering works.
* Age classification works.

### Duplicate Detection

* Exact matching works.
* Normalization works.
* Potential duplicates can be reviewed.
* Duplicate decisions are audited.

### Audit

* Create/update/archive/restore operations are logged.
* Actor is recorded.
* Changes are recorded.
* Audit records are immutable through normal application interfaces.
* Feature-flag changes are audited.

### Dashboards

* Municipality-wide statistics work.
* Barangay statistics work.
* Minors and seniors can be reported.

### Security

* Unauthorized API access is denied.
* Cross-barangay access is denied where applicable.
* Cross-municipality access is denied.
* Tenant data is scoped at the server/database-query level.
* Feature-flag manipulation cannot bypass permissions.

---

# 90. Long-Term Platform Architecture

```text
                         MICS PLATFORM
                              │
               ┌──────────────┴──────────────┐
               │                             │
        Platform Administration        Municipality Tenants
                                             │
                     ┌───────────────────────┼───────────────────┐
                     │                       │                   │
                 Branding                 Domains          Feature Flags
                     │                       │                   │
                     └───────────────────────┼───────────────────┘
                                             │
                                          Users
                                             │
                                          Barangays
                                             │
                                          Residents
                                             │
                            ┌────────────────┼────────────────┐
                            │                │                │
                         Minors           Seniors         Households
                            │                │                │
                            └────────────────┼────────────────┘
                                             │
                                      Consolidated Data
                                             │
                           ┌─────────────────┼─────────────────┐
                           │                 │                 │
                       Dashboards         Reports          Analytics
```

Feature rollout becomes:

```text
                    MICS CODEBASE
                         │
          ┌──────────────┼──────────────┐
          │              │              │
      Municipality A Municipality B Municipality C
          │              │              │
    Feature ON      Feature OFF     Feature BETA
```

---

# 91. Final Product Definition

MICS is:

> **A multi-tenant, municipality-branded information and consolidation platform for Philippine municipalities and cities, where barangays maintain structured resident information while authorized municipal personnel can securely view, consolidate, analyze, and report data across barangays. The platform supports municipality-specific domains, branding, modular functionality, and controlled feature rollout through OpenFeature.**

The platform's foundational architectural concepts are:

### Tenant

A municipality/city.

### Domain

The mechanism that identifies the tenant from the user's URL.

### Branding

The visual identity associated with the tenant.

### Scope Hierarchy

Municipality → Barangay → User scope.

Named "Scope Hierarchy" rather than "Organization" because Clerk uses
*Organization* for the tenant itself (§16). One word with two meanings in the
same system is a reliable source of bugs.

### Permission

The action a user is allowed to perform.

### Scope

The organizational boundary within which the permission applies.

### Feature Flag

A controlled mechanism determining whether a product capability is enabled for a tenant, role, environment, or other supported targeting context.

### Resident

The primary data entity of the MVP.

### Audit

The immutable history of important system actions.

### Module

A reusable business capability built on top of the platform foundation.

---

# 92. Core Architectural Principle

The fundamental request lifecycle should be:

```text
                    HTTP REQUEST
                         │
                         ▼
                      HOSTNAME
                         │
                         ▼
                  TENANT RESOLVER
                         │
                         ▼
                    MUNICIPALITY
                         │
              ┌──────────┴───────────┐
              │                      │
           BRANDING             CLERK SESSION
                                     │
                                     ▼
                            ACTIVE ORGANIZATION
                                     │
                                     ▼
                          MATCHES THE MUNICIPALITY?
                                     │
                                     ▼
                               APPLICATION USER
                                     │
                              ┌──────┴───────┐
                              │              │
                             ROLE         DATA SCOPE
                              │              │
                              └──────┬───────┘
                                     │
                                     ▼
                               AUTHORIZATION
                                     │
                                     ▼
                              FEATURE EVALUATION
                                     │
                                     ▼
                               BUSINESS LOGIC
                                     │
                                     ▼
                                 DRIZZLE
                                     │
                                     ▼
                              NEON POSTGRES
```

The critical rules are:

> **The hostname determines the tenant context. Authentication determines who the user is. The active organization must agree with the hostname before any tenant data is read. Authorization determines what that user can do. Feature flags determine what product capabilities are available. Tenant-aware database queries enforce the actual data boundary.**

And:

> **Feature flags control product behavior; they do not replace authorization or tenant isolation.**

---

# 93. Success Metrics

## Adoption

* Number of active municipalities
* Number of active barangays
* Number of active users
* Percentage of barangays onboarded

## Data Quality

* Duplicate rate
* Missing DOB rate
* Invalid-record rate
* Record completeness

## Efficiency

* Resident registration time
* Search time
* Report generation time
* Manual consolidation effort reduced

## Platform

* Uptime
* API response time
* Error rate
* Tenant resolution success rate
* Domain verification success rate
* Feature-flag evaluation latency
* Feature-flag cache hit rate

---

# 94. Product Roadmap Summary

### MVP

```text
Multi-Tenant Foundation
        ↓
Municipality + Barangays
        ↓
Users + RBAC
        ↓
Tenant Domains
        ↓
Municipality Branding
        ↓
OpenFeature
        ↓
Tenant Feature Flags
        ↓
Resident Registry
        ↓
Duplicate Detection
        ↓
Audit Logs
        ↓
Dashboards
        ↓
Reports
```

### MVP+

```text
Custom Government Domains
        ↓
Bulk Import
        ↓
Household Registry
        ↓
Advanced Reporting
        ↓
Notifications
        ↓
Data Quality Management
```

### Future Platform

```text
Resident Registry
        +
Household Registry
        +
Senior Citizens
        +
PWD
        +
Health
        +
Social Welfare
        +
Agriculture
        +
Education
        +
Other Municipal Modules
```

The core platform remains the same while municipalities receive their own **domain, branding, users, barangays, configuration, feature rollout, and data**.
