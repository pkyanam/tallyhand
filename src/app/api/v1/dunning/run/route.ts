import { getServerProvider } from "@/server/provider";
import { requireApiToken } from "@/server/auth";
import { badRequest, ok } from "@/server/http";
import { runDunning } from "@/server/dunning";
import { withIdempotency } from "../../_lib/idempotency";
import { isDryRun } from "../../_lib/query";

export const runtime = "nodejs";

/**
 * Record the reminders and late fees that are due on overdue invoices, and
 * report per invoice what was recorded, charged and skipped. Emails no one.
 *
 * - `?dry_run=true` (or `{ "dryRun": true }`) returns the same report and changes nothing.
 *   Any other value of either is refused before this runs (see request-input).
 * - Optional body `{ "invoiceIds": [...] }` scopes the run; leave it out for every invoice.
 * - Safe to repeat: a second run finds nothing left to do. Also accepts
 *   `Idempotency-Key` (real runs only, so a retried key can't replay a preview).
 */
export async function POST(req: Request) {
  const authErr = await requireApiToken(req, { preview: "query or body", body: ["dryRun", "invoiceIds"] });
  if (authErr) return authErr;

  // Parse + validate before idempotency: the wrapper only inspects
  // headers, so reading the body here is safe.
  const body: unknown = await req.clone().json().catch(() => null);
  const parsed = body as { dryRun?: unknown; invoiceIds?: unknown } | null;

  const dryRun = isDryRun(req) || (parsed != null && parsed.dryRun === true);
  let invoiceIds: string[] | undefined;
  if (parsed != null && parsed.invoiceIds !== undefined) {
    if (
      !Array.isArray(parsed.invoiceIds) ||
      !parsed.invoiceIds.every((id) => typeof id === "string")
    ) {
      return badRequest("invoiceIds must be an array of strings");
    }
    // An empty list used to mean every invoice, which is the opposite of what it says.
    if (parsed.invoiceIds.length === 0) {
      return badRequest("invoiceIds is empty; name at least one invoice, or leave it out to check every invoice");
    }
    invoiceIds = parsed.invoiceIds;
  }

  const run = async () => {
    const provider = getServerProvider();
    const settings = await provider.getSettings();
    const report = await runDunning(provider, settings, { dryRun, invoiceIds });
    return ok(report);
  };

  if (dryRun) return run();
  return withIdempotency(req, run);
}
