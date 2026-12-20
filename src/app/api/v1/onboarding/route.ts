import { z } from "zod";
import { withApiRequestCache } from "@/lib/auth/request-cache";
import { getServerProvider } from "@/server/provider";
import { requireApiOrSession } from "../_lib/sync-auth";
import { withIdempotency } from "../_lib/idempotency";
import { settingsPatchSchema } from "@/server/validation";
import { lateFeeWarnings, settingsChangeProblem, settingsRevision } from "@/core/settings";
import { badRequest, ok, json } from "@/server/http";
import { isDryRun } from "../_lib/query";
import { ONBOARDING_INTENTS, onboardingReadiness } from "@/server/agent-onboarding";

export const runtime = "nodejs";
const intentSchema = z.enum(ONBOARDING_INTENTS);
const configureSchema = z.object({ settings: settingsPatchSchema, intent: intentSchema.optional(), dryRun: z.boolean().optional() }).strict();
async function GETHandler(req: Request) {
  const denied = await requireApiOrSession(req, { query: ["intent"] }); if (denied) return denied;
  const parsed = intentSchema.safeParse(new URL(req.url).searchParams.get("intent") ?? "time_tracking");
  if (!parsed.success) return badRequest("Unknown onboarding intent", parsed.error.issues);
  return ok(onboardingReadiness(await getServerProvider().getSettings(), parsed.data));
}
async function POSTHandler(req: Request) {
  const denied = await requireApiOrSession(req, { preview: "query or body" }); if (denied) return denied;
  const parsed = configureSchema.safeParse(await req.clone().json().catch(() => null));
  if (!parsed.success) return badRequest("Invalid onboarding configuration", parsed.error.issues);
  const current = await getServerProvider().getSettings();
  const problem = await settingsChangeProblem(current, parsed.data.settings);
  if (problem) return problem.status === 409 ? json({ error: { code: "conflict", message: problem.message } }, 409) : badRequest(`${problem.message} Nothing was changed.`);
  const warnings = lateFeeWarnings(current, parsed.data.settings);
  if (parsed.data.dryRun || isDryRun(req)) return ok({ warnings, dryRun: true, valid: true, patch: parsed.data.settings });
  return withIdempotency(req, async () => {
    try {
      const settings = await getServerProvider().updateSettings(parsed.data.settings);
      return ok({ ...(warnings.length > 0 ? { warnings } : {}), ...onboardingReadiness(settings, parsed.data.intent), settings: { ...settings, revision: await settingsRevision(settings) } });
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 409) return json({ error: { code: "conflict", message: "These settings changed while this was being saved. Nothing was saved. Read them again and send the change with the new revision." } }, 409);
      return json({ error: { code: status === 403 ? "forbidden" : "settings_unavailable", message: status === 403 ? "Viewers have read-only access" : "Could not update settings. Please try again." } }, status === 403 ? 403 : 503);
    }
  });
}
export const GET = withApiRequestCache(GETHandler);
export const POST = withApiRequestCache(POSTHandler);
