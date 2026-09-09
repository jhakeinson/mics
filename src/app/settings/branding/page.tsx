import type { Metadata } from "next";

import type { BrandingReadPayload } from "@/app/api/branding/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { hasPermission } from "@/lib/authorization/permissions";
import { resolveRequestContext } from "@/modules/auth";
import { currentTenant } from "@/modules/tenants/current-tenant";

import { BrandingEditor } from "./editor";

export const metadata: Metadata = {
  title: "Branding",
  description: "The name, the colours and the notices this municipality's staff see.",
};

/**
 * Where a municipal administrator changes their municipality's appearance
 * (PRD §17, §19, §21.3; stories 1, 4, 5, 6, 7).
 *
 * A server component that queries nothing of its own: it reads
 * `/api/branding` as the signed-in user, so the §21.3 check governing the API
 * governs the page too and there is no privileged internal path beside it
 * (ADR-0001's amendment). The form writes back through the same route.
 */

/**
 * The municipality whose branding this request may publish, or nothing — the
 * UX half of §63.
 *
 * Checked here rather than left to the read, because §21.3 makes reading the
 * palette and publishing one separate grants: `GET /api/branding` answers an
 * actor holding only `org:branding:read`, and handing that actor an editor
 * whose every save is refused would be a worse answer than no editor. The
 * `PATCH` handler still refuses them independently (CODING_STANDARDS 1.6) —
 * hiding the form is not what stops them.
 *
 * Both halves of authorization, in the same pairing `src/app/api/branding/
 * authorize.ts` applies: the permission answers *may they do this at all*, and
 * the scope answers *to which rows* (§22.1, CODING_STANDARDS 1.3). A
 * barangay-scoped actor reaches no municipality-wide row and so reaches no
 * editor — otherwise they would be handed a form whose every save the route
 * refuses. An absent scope denies rather than widens (1.4).
 *
 * All the refusals collapse into one `null` on purpose. A resolution that
 * refused, and a hostname that names no municipality, are a signed-in visitor
 * on the platform's own hostname or on a hostname belonging to nobody, and
 * neither may learn anything about a municipality from which page they were
 * served (§15, CODING_STANDARDS 7.2).
 *
 * The name comes back with the verdict because the preview needs it: it is the
 * fallback the layout applies where no application name is set (§19), and it
 * is the hostname's resolution rather than anything the client could name
 * (CODING_STANDARDS 1.1).
 */
async function brandingEditorAccess(): Promise<{ municipalityName: string } | null> {
  const [resolution, tenant] = await Promise.all([resolveRequestContext(), currentTenant()]);

  if (resolution.kind !== "RESOLVED" || tenant.kind !== "TENANT") {
    return null;
  }

  const { context } = resolution;

  if (!hasPermission(context, "org:branding:update")) {
    return null;
  }

  return context.scope?.kind === "MUNICIPALITY"
    ? { municipalityName: tenant.tenant.name }
    : null;
}

export default async function BrandingPage() {
  const access = await brandingEditorAccess();

  if (access === null) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot change branding here. Ask a municipal administrator if you need to."
      />
    );
  }

  const result = await serverApiFetch<BrandingReadPayload>("/api/branding");

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Branding</h1>
        <p className="text-muted-foreground">
          What your staff see: the name of the system, its colours, and the notices you
          want on every page. Nothing changes until you save.
        </p>
      </header>

      {result.ok ? (
        <BrandingEditor initial={result.data} municipalityName={access.municipalityName} />
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}
