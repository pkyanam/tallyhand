import { withLinksOnSend } from "@/server/invoice-links";
import { withApiRequestCache } from "@/lib/auth/request-cache";
import { getServerProvider } from "@/server/provider";
import { requireApiOrSession } from "../../../_lib/sync-auth";
import { notFound, ok } from "@/server/http";
import { withIdempotency } from "../../../_lib/idempotency";
import { assertSendable, sendInvoice } from "@/core/billing-workflows";
import { withBillingErrors } from "../../_lib/billing-errors";
import { isDryRun } from "../../../_lib/query";

export const runtime = "nodejs";

/**
 * Mark an invoice sent. Idempotent: flips status to "sent" and marks every
 * task/expense referenced by its line items as billed. Safe to retry.
 * The draft-to-sent step creates the public link, unless the invoice is private
 * or its link was revoked. Emails no one.
 * Refused (409) when any of that work is on another invoice.
 * `?dry_run=true` returns what would change without mutating. Dry-run
 * responses are never stored under an Idempotency-Key.
 */
async function POSTHandler(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const params = await ctx.params;
  const authErr = await requireApiOrSession(req, { preview: true, body: [] });
  if (authErr) return authErr;
  const provider = getServerProvider();
  const invoice = await provider.getInvoice(params.id);
  if (!invoice) return notFound("invoice");
  return withBillingErrors(async () => {
    await assertSendable(provider, invoice);
    if (isDryRun(req)) {
      const taskIds = invoice.lineItems
        .filter((l) => l.sourceType === "task" && l.sourceId)
        .map((l) => l.sourceId as string);
      const expenseIds = invoice.lineItems
        .filter((l) => l.sourceType === "expense" && l.sourceId)
        .map((l) => l.sourceId as string);
      return ok({
        dryRun: true,
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        currentStatus: invoice.status,
        wouldSetStatus: "sent",
        wouldMarkBilled: { taskIds, expenseIds },
      });
    }
    return withIdempotency(req, () => withBillingErrors(async () => {
      const justSent = await sendInvoice(provider, params.id);
      const updated = await provider.getInvoice(params.id);
      return ok(updated ? await withLinksOnSend(updated, justSent) : updated);
    }));
  });
}

export const POST = withApiRequestCache(POSTHandler);
