import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Ticket #41: where an uploaded asset is put, and what happens when there is
 * nowhere to put it.
 *
 * A unit test rather than part of the route suite, for one reason: whether
 * uploads are configured is read through `serverEnv()`, which memoizes the
 * whole environment on first use (`src/lib/env.ts`) — so the unconfigured case
 * cannot be reached by editing `process.env` in a suite that has already
 * validated it. Mocking the reader is the only way to test the branch, and it
 * needs no database to do it.
 */

const env = vi.hoisted(() => ({ token: undefined as string | undefined }));

vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ BLOB_READ_WRITE_TOKEN: env.token }),
}));

const blob = vi.hoisted(() => ({
  calls: [] as { pathname: string; options: Record<string, unknown>; bytes: number }[],
}));

vi.mock("@vercel/blob", () => ({
  put: async (pathname: string, body: Blob, options: Record<string, unknown>) => {
    blob.calls.push({ pathname, options, bytes: body.size });

    return { url: `https://blob.example/${pathname}` };
  },
}));

const { storeBrandingAsset } = await import("@/modules/branding/asset-storage");
const { AppError } = await import("@/lib/errors/app-error");

const MUNICIPALITY_ID = "018f2a3c-0000-7000-8000-000000000001";

/** Only the field the storage path reads; the rest of a context is irrelevant. */
const context = { municipalityId: MUNICIPALITY_ID } as Parameters<typeof storeBrandingAsset>[0];

const bytes = () => new Uint8Array(new ArrayBuffer(8));

beforeEach(() => {
  blob.calls = [];
  env.token = "vercel_blob_rw_test-token";
});

describe("storing an asset", () => {
  it("files it under the resolved tenant, never under anything a client named", async () => {
    await storeBrandingAsset(context, "logo", "image/png", bytes());

    expect(blob.calls[0]!.pathname).toMatch(
      new RegExp(`^branding/${MUNICIPALITY_ID}/logo-[0-9a-f-]+\\.png$`),
    );
  });

  it("names the object by kind and by the media type the bytes are", async () => {
    await storeBrandingAsset(context, "favicon", "image/x-icon", bytes());

    expect(blob.calls[0]!.pathname).toMatch(/\/favicon-[0-9a-f-]+\.ico$/);
    expect(blob.calls[0]!.options.contentType).toBe("image/x-icon");
  });

  it("passes the configured token rather than leaving the uploader to find one", async () => {
    await storeBrandingAsset(context, "logo", "image/png", bytes());

    expect(blob.calls[0]!.options.token).toBe("vercel_blob_rw_test-token");
  });

  it("gives each save its own object, so a replacement is never served from cache", async () => {
    await storeBrandingAsset(context, "logo", "image/png", bytes());
    await storeBrandingAsset(context, "logo", "image/png", bytes());

    expect(blob.calls[0]!.pathname).not.toBe(blob.calls[1]!.pathname);
  });

  it("answers with the URL storage returned", async () => {
    const url = await storeBrandingAsset(context, "logo", "image/png", bytes());

    expect(url).toBe(`https://blob.example/${blob.calls[0]!.pathname}`);
  });
});

describe("when uploads are not configured", () => {
  beforeEach(() => {
    env.token = undefined;
  });

  it("fails as our fault rather than the administrator's", async () => {
    await expect(storeBrandingAsset(context, "logo", "image/png", bytes())).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
    });
  });

  it("is an AppError, so the contract reports it rather than a stack trace", async () => {
    await expect(
      storeBrandingAsset(context, "logo", "image/png", bytes()),
    ).rejects.toBeInstanceOf(AppError);
  });

  it("uploads nothing", async () => {
    await storeBrandingAsset(context, "logo", "image/png", bytes()).catch(() => undefined);

    expect(blob.calls).toEqual([]);
  });
});
