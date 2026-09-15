import { describe, expect, it } from "vitest";

import type { RequestContext } from "@/lib/auth/request-context";
import {
  csvDocument,
  residentExportCells,
  residentExportColumns,
  residentExportHeader,
  RESIDENT_EXPORT_COLUMNS,
  type ResidentExportRecord,
} from "@/modules/reports";
import { RESIDENT_CONTACT_PERMISSION } from "@/modules/residents/contact";
import { RESIDENT_COLUMNS, RESIDENT_COLUMN_LABELS } from "@/app/residents/columns";
import { RESIDENT_FIELD_LABELS } from "@/app/residents/labels";
import { permissionsForRole } from "@/lib/authorization/role-matrix";

/**
 * Ticket #128's disclosure rule (PRD §21.3, §50.1, §53, §54, §73): **the
 * columns of an export are derived from the caller's permissions, and a column
 * they may not have is absent from the header rather than blank.**
 *
 * Pure, so the whole rule is proved without a database, a request or a browser
 * (CODING_STANDARDS 8.1). What the integration suite proves is that the route
 * applies it to real rows; this proves what the rule *is*.
 *
 * The roles are read out of `ROLE_PERMISSION_MATRIX` rather than spelled as
 * arrays of permission strings, because §21.3 is reconciled configuration
 * (ADR-0014) and a test that hard-coded a role's grants would pass a matrix
 * change that took the grant away.
 */

const MUNICIPALITY = "0192f0e1-4c2a-7f3b-8a11-000000000001";

function asRole(role: Parameters<typeof permissionsForRole>[0]): RequestContext {
  return {
    municipalityId: MUNICIPALITY,
    clerkUserId: "user_2clerk",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: role,
    permissions: [...permissionsForRole(role)],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: null,
    userAgent: null,
  };
}

const RECORD: ResidentExportRecord = {
  residentCode: "RES-000123",
  name: "Juan Santos Dela Cruz Jr.",
  dateOfBirth: "1990-01-15",
  age: "36",
  sex: "Male",
  barangay: "San Isidro",
  classification: "Adult",
  status: "Active",
  mobileNumber: "+639171234567",
};

const MOBILE_HEADER = "Mobile number";

function headerFor(role: Parameters<typeof permissionsForRole>[0]): readonly string[] {
  return residentExportHeader(residentExportColumns(asRole(role)));
}

describe("the two roles §21.3 gives `org:report:export` (#128)", () => {
  /**
   * The municipal employee is the case the criterion is really about, and it
   * is not contrived: §21.3 grants them `org:report:export` and deliberately
   * withholds every resident *write* — which is §78's "reads every barangay,
   * mutates none". `RESIDENT_CONTACT_PERMISSION` is `org:resident:update`
   * (`@/modules/residents/contact` argues why), so the one role the platform
   * expects to do most of the exporting is exactly the role that may not see a
   * mobile number.
   */
  it("gives a municipal employee every column but the mobile number", () => {
    const header = headerFor("org:municipal_employee");

    expect(header).not.toContain(MOBILE_HEADER);
    // Absent, and nothing else shifted: the restricted column is last, so the
    // narrower file is a prefix of the wider one and the two lay side by side.
    expect(header).toEqual(
      headerFor("org:municipal_admin").filter((column) => column !== MOBILE_HEADER),
    );
  });

  it("gives a municipal administrator the mobile number, because they hold the grant", () => {
    expect(permissionsForRole("org:municipal_admin")).toContain(RESIDENT_CONTACT_PERMISSION);
    expect(headerFor("org:municipal_admin")).toContain(MOBILE_HEADER);
  });
});

describe("a withheld column is absent, never blank (§73)", () => {
  it("writes no empty field where the column would have been", () => {
    const columns = residentExportColumns(asRole("org:municipal_employee"));
    const document = csvDocument(residentExportHeader(columns), [
      residentExportCells(RECORD, columns),
    ]);
    const [header, row] = document.split("\r\n");

    // The count of commas is the claim: a blank column would keep the arity and
    // tell the reader a number exists and was withheld from them — which is a
    // fact about their access, written into the part of a file that gets pasted
    // into a mail, a memo and a second spreadsheet.
    expect(header?.split(",")).toHaveLength(RESIDENT_EXPORT_COLUMNS.length - 1);
    expect(row?.split(",")).toHaveLength(RESIDENT_EXPORT_COLUMNS.length - 1);
    expect(document).not.toContain("+639171234567");
  });

  it("puts the number in the file for a caller who may read it", () => {
    const columns = residentExportColumns(asRole("org:municipal_admin"));

    expect(residentExportCells(RECORD, columns)).toContain("+639171234567");
  });

  it("writes an empty field for a resident who simply has no number", () => {
    const columns = residentExportColumns(asRole("org:municipal_admin"));
    const cells = residentExportCells({ ...RECORD, mobileNumber: null }, columns);

    // The one reading a blank cell may have, and it is true: the column is
    // there, so "no number recorded" is the only thing absence can mean.
    expect(cells.at(-1)).toBeNull();
    expect(columns.at(-1)?.header).toBe(MOBILE_HEADER);
  });
});

describe("the header and the rows are one reading of the permission", () => {
  it("projects every row through the columns the header was written from", () => {
    const columns = residentExportColumns(asRole("org:municipal_employee"));

    expect(residentExportCells(RECORD, columns)).toHaveLength(
      residentExportHeader(columns).length,
    );
  });

  it("names a field the record actually has, for every column", () => {
    // The compile-time claim, restated at runtime so a refactor that widened
    // `key` cannot quietly produce a column of `undefined`.
    for (const column of RESIDENT_EXPORT_COLUMNS) {
      expect(RECORD).toHaveProperty(column.key);
    }
  });

  it("restricts exactly one column today, on the grant declared in one place", () => {
    const restricted = RESIDENT_EXPORT_COLUMNS.filter(
      (column) => column.permission !== undefined,
    );

    // Pinned deliberately (CODING_STANDARDS 8.5): a second restricted column is
    // a second disclosure decision, and it should not arrive without somebody
    // changing this line and saying why.
    expect(restricted.map((column) => column.header)).toEqual([MOBILE_HEADER]);
    expect(restricted[0]?.permission).toBe(RESIDENT_CONTACT_PERMISSION);
  });
  it("spells §50's seven exactly as the screen spells them, in the screen's order", () => {
    // The docstring over `RESIDENT_EXPORT_COLUMNS` claims these are "§50's
    // seven, in §50's order". Until this test the claim was prose: both lists
    // spell the same seven headings independently, so renaming a column on
    // screen left the file still carrying the old word, and nothing failed.
    //
    // Pinned against the screen's own declarations rather than against string
    // literals, which is what makes it a drift test: a heading reworded in
    // `columns.ts` fails here until the file is reworded to match, and a reader
    // comparing the download against the page keeps seeing one vocabulary.
    const onScreen = RESIDENT_COLUMNS.map((column) => RESIDENT_COLUMN_LABELS[column]);
    const inFile = RESIDENT_EXPORT_COLUMNS.map((column) => column.header);

    // The resident code leads the file and travels inside the name cell on
    // screen, so it has no heading of its own there; the mobile number trails
    // it and is restricted. §50's seven are what lies between them.
    expect(inFile.slice(1, 1 + onScreen.length)).toEqual(onScreen);
  });

  it("spells the restricted heading as the record page spells it", () => {
    // `labels.ts` holds the third spelling of "Mobile number" (the field label
    // on a resident's own page). Same argument as above: one word for one
    // thing, wherever a reader meets it.
    expect(MOBILE_HEADER).toBe(RESIDENT_FIELD_LABELS.mobileNumber);
  });
});
