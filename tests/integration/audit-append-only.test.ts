import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  type AuditLog,
  type NewMunicipality,
  auditLogs,
  barangays,
  municipalities,
  residentCodeCounters,
  residents,
  users,
} from "@/db/schema";
import type { RequestContext } from "@/lib/auth/request-context";
import type {
  BarangayScopedRequestContext,
  ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { type AuditRequestContext, writeAuditLog } from "@/modules/audit";
import type { RegisterResidentInput, UpdateResidentInput } from "@/modules/residents/contract";
import { archiveResident, editResident, registerResident } from "@/modules/residents";

import { closeClient, testDb } from "../helpers/db";

/**
 * #109's two halves that need a database: the trail refuses to be changed
 * **by attempt**, and a mutation whose audit row cannot be written leaves
 * nothing behind **by transaction** (§46, §84, CODING_STANDARDS 4.2, 4.6).
 *
 * The third half — that no path in `src/` issues such a write in the first
 * place — reads source rather than rows and lives in
 * `tests/unit/audit-append-only-contract.test.ts`.
 *
 * Everything here goes through the application's own client and the
 * application's own module functions. There is no update or delete of an audit
 * row to call, which is the point, so the attempt is constructed: the same
 * drizzle builder over the same `auditLogs` table that a future "fix" would
 * reach for. `node-postgres` over the direct endpoint, like the rest of the
 * integration suite, because `neon-http` cannot open a transaction
 * (CODING_STANDARDS 4.3).
 */

const db = testDb();

const SAN_ROQUE: NewMunicipality = {
  name: "Municipality of San Roque",
  province: "Northern Samar",
  region: "Region VIII (Eastern Visayas)",
};

const CORRELATION_ID = "9f1d5f0e-2b3a-4c5d-8e7f-0a1b2c3d4e5f";

const CLERK_USER_ID = "user_109_append_only";
const CLERK_ORG_ID = "org_109_append_only";
const ACTOR_ROLE = "org:barangay_admin";

/**
 * Postgres' `insufficient_privilege`, which is what both halves of the
 * protection raise — the revoked grant because the server raises it, and the
 * trigger because it is told to. A caller therefore sees one failure whichever
 * of them fired, and this assertion does not have to know which did.
 */
const INSUFFICIENT_PRIVILEGE = "42501";

/** Postgres' `check_violation`, which is how the audit write is made to fail. */
const CHECK_VIOLATION = "23514";

type Fixture = {
  municipalityId: string;
  barangayId: string;
  context: BarangayScopedRequestContext;
  entry: AuditLog;
};

let fixture: Fixture;

function requestContext(municipalityId: string, actorId: string): RequestContext {
  return {
    municipalityId,
    clerkUserId: CLERK_USER_ID,
    organizationId: CLERK_ORG_ID,
    actorId,
    actorRole: ACTOR_ROLE,
    permissions: [],
    scope: null,
    correlationId: CORRELATION_ID,
    ipAddress: "203.0.113.7",
    userAgent: "Mozilla/5.0 (integration test)",
  };
}

const NEW_RESIDENT: RegisterResidentInput = {
  firstName: "Amihan",
  middleName: null,
  lastName: "Dela Cruz",
  suffix: null,
  dateOfBirth: "1990-04-17",
  sex: "FEMALE",
  civilStatus: "SINGLE",
  citizenship: null,
  purokSitio: null,
  houseNumber: null,
  street: null,
  additionalAddress: null,
  mobileNumber: null,
  email: null,
};

const CORRECTION: UpdateResidentInput = { lastName: "Dela Cruz-Reyes" };

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  // `audit_logs` restricts rather than cascades, so it is named explicitly —
  // and `truncate` is deliberately still possible: it is a privilege of its
  // own, and neither the revocation nor the trigger touches it.
  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${barangays}, ${residents}, ${residentCodeCounters}, ${users} cascade`,
  );

  const [municipality] = await db.insert(municipalities).values(SAN_ROQUE).returning();
  const [barangay] = await db
    .insert(barangays)
    .values({ municipalityId: municipality!.id, name: "Barangay Poblacion" })
    .returning();

  // §46 names its actor by the mirrored `users` row, and `residents` carries a
  // foreign key to it: the registration below cannot be written by an actor
  // the mirror has never seen.
  const [actor] = await db
    .insert(users)
    .values({
      municipalityId: municipality!.id,
      barangayId: barangay!.id,
      clerkUserId: CLERK_USER_ID,
      clerkOrgId: CLERK_ORG_ID,
      role: ACTOR_ROLE,
      lastEventAt: new Date(),
    })
    .returning();

  const context: BarangayScopedRequestContext = {
    ...requestContext(municipality!.id, actor!.id),
    municipalityId: municipality!.id,
    scope: { kind: "BARANGAY", barangayId: barangay!.id },
  };

  const entry = await writeAuditLog(context satisfies AuditRequestContext, db, {
    entityType: "municipality",
    entityId: municipality!.id,
    action: "municipality.created",
  });

  fixture = {
    municipalityId: municipality!.id,
    barangayId: barangay!.id,
    context,
    entry,
  };
});

afterAll(async () => {
  await closeClient(db);
});

async function entries(): Promise<AuditLog[]> {
  return db.select().from(auditLogs);
}

describe("a deliberate change to an audit row (§46, CODING_STANDARDS 4.6)", () => {
  it("refuses an update issued through the application's own client", async () => {
    await expect(
      db
        .update(auditLogs)
        .set({ action: "municipality.updated" })
        .where(eq(auditLogs.id, fixture.entry.id)),
    ).rejects.toMatchObject({ cause: { code: INSUFFICIENT_PRIVILEGE } });

    expect(await entries()).toEqual([fixture.entry]);
  });

  it("refuses a delete issued through the application's own client", async () => {
    await expect(
      db.delete(auditLogs).where(eq(auditLogs.id, fixture.entry.id)),
    ).rejects.toMatchObject({ cause: { code: INSUFFICIENT_PRIVILEGE } });

    expect(await entries()).toEqual([fixture.entry]);
  });

  it("refuses the unfiltered forms too, which are the ones that would matter", async () => {
    // A `where` omitted by mistake is how one bad statement becomes the whole
    // trail. The refusal is per row and does not depend on the predicate.
    await expect(db.update(auditLogs).set({ actorId: null })).rejects.toMatchObject({
      cause: { code: INSUFFICIENT_PRIVILEGE },
    });
    await expect(db.delete(auditLogs)).rejects.toMatchObject({
      cause: { code: INSUFFICIENT_PRIVILEGE },
    });

    expect(await entries()).toEqual([fixture.entry]);
  });

  it("refuses raw SQL as readily, so it is the database refusing and not the ORM", async () => {
    await expect(
      db.execute(sql`update ${auditLogs} set action = 'tampered'`),
    ).rejects.toMatchObject({ cause: { code: INSUFFICIENT_PRIVILEGE } });
    await expect(db.execute(sql`delete from ${auditLogs}`)).rejects.toMatchObject({
      cause: { code: INSUFFICIENT_PRIVILEGE },
    });

    expect(await entries()).toEqual([fixture.entry]);
  });

  it("takes the transaction around it down, so no mutation rides on the attempt", async () => {
    await expect(
      db.transaction(async (tx) => {
        await tx
          .update(municipalities)
          .set({ name: "City of San Roque" })
          .where(eq(municipalities.id, fixture.municipalityId));

        await tx.delete(auditLogs).where(eq(auditLogs.id, fixture.entry.id));
      }),
    ).rejects.toMatchObject({ cause: { code: INSUFFICIENT_PRIVILEGE } });

    const [municipality] = await db
      .select()
      .from(municipalities)
      .where(eq(municipalities.id, fixture.municipalityId));

    expect(municipality!.name).toBe(SAN_ROQUE.name);
    expect(await entries()).toEqual([fixture.entry]);
  });

  it("still appends, reads and truncates — the trail is append-only, not read-only", async () => {
    const appended = await writeAuditLog(fixture.context, db, {
      entityType: "municipality",
      entityId: fixture.municipalityId,
      action: "municipality.updated",
    });

    expect(await entries()).toHaveLength(2);
    expect(await db.select().from(auditLogs).where(eq(auditLogs.id, appended.id))).toEqual([
      appended,
    ]);

    // The suite's own teardown. `TRUNCATE` is a privilege of its own and fires
    // only `BEFORE TRUNCATE` triggers, of which there is none — so every other
    // integration suite goes on being able to reset between tests. What that
    // costs is asserted below, under the shape of the protection.
    await expect(db.execute(sql`truncate table ${auditLogs} cascade`)).resolves.toBeDefined();
    expect(await entries()).toEqual([]);
  });
});

/**
 * What the database's refusal covers and what it does not, asserted rather
 * than described, because the honest account of it is the part most likely to
 * be read as stronger than it is (#109, `0018_audit_logs_append_only.sql`).
 */
describe("the shape of the database's protection", () => {
  it("carries a statement-level trigger on update and delete, and it is enabled", async () => {
    const result = await db.execute<{ tgname: string; tgenabled: string }>(
      sql`select tgname, tgenabled from pg_trigger
          where tgrelid = 'public.audit_logs'::regclass and not tgisinternal`,
    );

    // `O` is "fires in the origin session", which is Postgres' default and the
    // only setting under which this fires for ordinary application traffic.
    expect(result.rows).toEqual([
      { tgname: "audit_logs_no_update_or_delete", tgenabled: "O" },
    ]);
  });

  it("has had UPDATE and DELETE revoked from the role that connects", async () => {
    const result = await db.execute<{ privilege_type: string }>(
      sql`select privilege_type from information_schema.role_table_grants
          where table_schema = 'public' and table_name = 'audit_logs'
            and grantee = current_user
          order by privilege_type`,
    );

    const granted = result.rows.map((row) => row.privilege_type);

    expect(granted).not.toContain("UPDATE");
    expect(granted).not.toContain("DELETE");
    // Appending and reading are untouched, and so is the suite's teardown.
    expect(granted).toEqual(expect.arrayContaining(["INSERT", "SELECT", "TRUNCATE"]));
  });

  it("does not stop a superuser, which is why the trigger and not the grant is what refused above", async () => {
    const result = await db.execute<{ superuser: boolean; may_update: boolean }>(
      sql`select rolsuper as superuser,
                 has_table_privilege(current_user, 'public.audit_logs', 'UPDATE') as may_update
          from pg_roles where rolname = current_user`,
    );

    const [role] = result.rows;

    // The local container and the pull-request gate's service container both
    // run as `mics`, a superuser, so the server answers "yes, you may update"
    // despite the revocation two tests up: a superuser bypasses ACL checks
    // entirely. An ordinary **owner** does not — revoking a privilege from the
    // owner denies the owner — so on a Neon branch the revocation is what
    // refuses and here the trigger is. That is the whole reason for having
    // both, and it is why this assertion is `true` rather than `false`: the
    // environment the suite runs in is the one where the grant proves nothing.
    //
    // A superuser can still disable the trigger, and nothing inside one
    // database can bind the role that owns it. Beyond this point the guarantee
    // is retention and off-site storage (§46), not a constraint.
    expect(role!.superuser).toBe(true);
    expect(role!.may_update).toBe(true);
  });

  it("refuses a statement that would have matched no rows, so nothing reads as allowed", async () => {
    // The trigger is `FOR EACH STATEMENT` for this: a row-level one never
    // fires for an `UPDATE ... WHERE false`, which would return success and
    // teach the caller that the statement is permitted.
    await expect(
      db.update(auditLogs).set({ action: "tampered" }).where(sql`false`),
    ).rejects.toMatchObject({ cause: { code: INSUFFICIENT_PRIVILEGE } });
  });

  it("goes on permitting TRUNCATE, which is the largest thing neither layer covers", async () => {
    // Stated as a passing assertion rather than as a paragraph: one
    // `TRUNCATE` empties the trail and neither the revocation nor the trigger
    // refuses it. Refusing it was weighed and costs the integration suite its
    // teardown either way — a `BEFORE TRUNCATE` trigger binds a superuser, and
    // revoking the privilege binds an ordinary owner, which is what the suite
    // would be the day it is pointed at a Neon branch. So application code is
    // kept clear of it by the source scan instead
    // (`tests/unit/audit-append-only-contract.test.ts`), and this is the note
    // that the database is not the thing stopping it.
    await expect(db.execute(sql`truncate table ${auditLogs} cascade`)).resolves.toBeDefined();

    expect(await entries()).toEqual([]);
  });
});

/**
 * A mutation whose audit row cannot be written leaves no trace of itself
 * (§84, CODING_STANDARDS 4.2) — asserted on each of the three shapes a
 * mutation comes in rather than on one path, because the property belongs to
 * every one of them and each had to remember the transaction separately.
 *
 * The audit write is made to fail at the database rather than by a mock: a
 * `CHECK` the row cannot satisfy, added for the duration of the call. Nothing
 * is stubbed, so what rolls back is the production statement sequence and the
 * production transaction, not a rehearsal of one.
 */
const REFUSAL_CONSTRAINT = "audit_logs_refuse_appends_under_test";

async function withAuditWritesRefused<T>(run: () => Promise<T>): Promise<T> {
  // `action` is `not null`, so `action is null` is unsatisfiable by
  // construction. `not valid` skips the scan of rows already written, which
  // the constraint would otherwise reject on the way in.
  await db.execute(
    sql`alter table ${auditLogs}
        add constraint ${sql.identifier(REFUSAL_CONSTRAINT)} check (action is null) not valid`,
  );

  try {
    return await run();
  } finally {
    await db.execute(
      sql`alter table ${auditLogs} drop constraint ${sql.identifier(REFUSAL_CONSTRAINT)}`,
    );
  }
}

describe("a mutation whose audit write fails (§84, CODING_STANDARDS 4.2)", () => {
  it("is itself a failure, so the refusal is not silent", async () => {
    await withAuditWritesRefused(async () => {
      await expect(
        registerResident(fixture.context, db, NEW_RESIDENT, null),
      ).rejects.toMatchObject({ cause: { code: CHECK_VIOLATION } });
    });
  });

  it("leaves no resident behind on a create", async () => {
    await withAuditWritesRefused(async () => {
      await expect(registerResident(fixture.context, db, NEW_RESIDENT, null)).rejects.toThrow();
    });

    expect(await db.select().from(residents)).toEqual([]);
    // And the resident code the registration spent came back with it: the
    // counter is allocated under a lock inside the same transaction.
    expect(await db.select().from(residentCodeCounters)).toEqual([]);
    expect(await entries()).toEqual([fixture.entry]);
  });

  it("leaves the record as it was on an update", async () => {
    const registration = await registerResident(fixture.context, db, NEW_RESIDENT, null);

    expect(registration.outcome).toBe("REGISTERED");
    const before = await db.select().from(residents);

    await withAuditWritesRefused(async () => {
      await expect(
        editResident(
          fixture.context satisfies ScopedRequestContext,
          db,
          before[0]!.id,
          CORRECTION,
          null,
        ),
      ).rejects.toThrow();
    });

    expect(await db.select().from(residents)).toEqual(before);
    // The registration's own entry, and nothing the refused edit added.
    expect(await entries()).toHaveLength(2);
  });

  it("leaves the status where it was on a status change", async () => {
    const registration = await registerResident(fixture.context, db, NEW_RESIDENT, null);

    expect(registration.outcome).toBe("REGISTERED");
    const before = await db.select().from(residents);

    expect(before[0]!.status).toBe("ACTIVE");
    expect(before[0]!.deletedAt).toBeNull();

    await withAuditWritesRefused(async () => {
      await expect(
        archiveResident(fixture.context, db, before[0]!.id, {
          reason: "Moved to another municipality",
        }),
      ).rejects.toThrow();
    });

    // §47's four columns and the status that has to agree with them: a record
    // out of circulation with nobody accountable for it is the one row the
    // audit trail exists to make impossible.
    expect(await db.select().from(residents)).toEqual(before);
    expect(await entries()).toHaveLength(2);
  });
});
