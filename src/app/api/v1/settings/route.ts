import { withApiRequestCache } from "@/lib/auth/request-cache";
import { getServerProvider } from "@/server/provider";
import { requireApiOrSession } from "../_lib/sync-auth";
import { badRequest, ok, json } from "@/server/http";
import { withIdempotency } from "../_lib/idempotency";
import { settingsPatchSchema } from "@/server/validation";
import { lateFeeWarnings, settingsChangeProblem, settingsRevision } from "@/core/settings";
import type { Settings } from "@/core/entities";
import { isDryRun } from "../_lib/query";

export const runtime = "nodejs";

/** Read the singleton settings (business profile, invoice prefs, …). */
async function GETHandler(req: Request) {
  const started = performance.now();
  const authErr = await requireApiOrSession(req);
  if (authErr) return authErr;
  const authenticated = performance.now();
  try {
    const settings = await getServerProvider().getSettings();
    // The revision lets a later save say which settings it was based on.
    const response = ok({ ...settings, revision: await settingsRevision(settings) });
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("Server-Timing", `auth;dur=${(authenticated - started).toFixed(1)}, storage;dur=${(performance.now() - authenticated).toFixed(1)}, app;dur=${(performance.now() - started).toFixed(1)}`);
    return response;
  } catch (error) {
    const status = (error as { status?: number }).status;
    return json({ error: { code: "settings_unavailable", message: "Could not load settings. Please try again." } },
      status && status >= 400 && status <= 599 ? status : 503);
  }
}

/** Partially update settings. Nested objects merge key-wise. */
async function PATCHHandler(req: Request) {
  const authErr = await requireApiOrSession(req, { preview: true });
  if (authErr) return authErr;
  const body: unknown = await req.clone().json().catch(() => null);
  const parsed = settingsPatchSchema.safeParse(body);
  if (!parsed.success) return badRequest("Invalid settings patch", parsed.error.issues);
  // Storage refuses the same, but its message does not reach the caller from Convex.
  const current = await getServerProvider().getSettings();
  const problem = await settingsChangeProblem(current, parsed.data);
  if (problem) return refused(problem);
  const warnings = lateFeeWarnings(current, parsed.data);
  if (isDryRun(req)) return ok({ warnings, dryRun: true, valid: true, patch: parsed.data });
  return withIdempotency(req, async () => {
    let settings: Settings;
    try { settings = await getServerProvider().updateSettings(parsed.data); }
    catch (error) {
      // Changed by someone else between the check above and the save.
      if ((error as { status?: number }).status === 409) return refused({ status: 409, message: "These settings changed while this was being saved. Nothing was saved. Read them again and send the change with the new revision." });
      throw error;
    }
    // Anything the save did not do that the caller may expect comes first, before
    // settings that can hold a large logo, so a reader that cuts the reply short still sees it.
    return ok({ ...(warnings.length > 0 ? { warnings } : {}), ...settings, revision: await settingsRevision(settings) });
  });
}

function refused({ status, message }: { status: 400 | 409; message: string }) {
  return status === 409
    ? json({ error: { code: "conflict", message } }, 409)
    : badRequest(`${message} Nothing was changed.`);
}

export const GET = withApiRequestCache(GETHandler);
export const PATCH = withApiRequestCache(PATCHHandler);
