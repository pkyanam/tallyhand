import { withApiRequestCache } from "@/lib/auth/request-cache";
import { getServerProvider } from "@/server/provider";
import { requireApiOrSession } from "../_lib/sync-auth";
import { badRequest, ok, json } from "@/server/http";
import { withIdempotency } from "../_lib/idempotency";
import { settingsPatchSchema } from "@/server/validation";
import { lateFeeProblem, lateFeeWarnings } from "@/core/settings";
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
    const response = ok(settings);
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
  let warnings: string[] = [];
  if (parsed.data.dunning) {
    // Storage refuses this too, but its message does not reach the caller from Convex.
    const current = await getServerProvider().getSettings();
    const problem = lateFeeProblem(current, parsed.data);
    if (problem) return badRequest(`${problem} Nothing was changed.`);
    warnings = lateFeeWarnings(current, parsed.data);
  }
  if (isDryRun(req)) return ok({ dryRun: true, valid: true, patch: parsed.data, warnings });
  return withIdempotency(req, async () => ok(await getServerProvider().updateSettings(parsed.data)));
}

export const GET = withApiRequestCache(GETHandler);
export const PATCH = withApiRequestCache(PATCHHandler);
