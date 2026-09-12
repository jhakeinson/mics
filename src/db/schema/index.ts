// Tables are re-exported from here so `db.query.*` and the migration generator
// see the whole schema. Add each table module as it lands (PRD §58).
export * from "./audit-logs";
export * from "./barangays";
export * from "./duplicate-candidates";
export * from "./feature-flags";
export * from "./municipalities";
export * from "./municipality-branding";
export * from "./municipality-domains";
export * from "./pending-invitations";
export * from "./processed-webhook-events";
export * from "./residents";
export * from "./system-settings";
export * from "./users";
