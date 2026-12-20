import { withInvoiceLinks } from "@/server/invoice-links";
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
 * Creates the public link unless the invoice is private. Emails no one.
 * Refused (409) when any of that work is on another invoice.
 * `?dry_run=true` returns what would change without mutating. Dry-run
 * responses are never stored under an Idempotency-Key.
 */
async function POSTHandler(
  req: Request,
  { params }: { params: { id: string } },
) {
  const authErr = await requireApiOrSession(req);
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
      await sendInvoice(provider, params.id);
      const updated = await provider.getInvoice(params.id);
      // First moment the client should see it: create the public link, unless
    // the owner turned links off. A repeated send returns the same link.
    return ok(updated ? await withInvoiceLinks(updated, updated.cloudLinkEnabled !== false) : updated);
    }));
  });
}

export const POST = withApiRequestCache(POSTHandler);
