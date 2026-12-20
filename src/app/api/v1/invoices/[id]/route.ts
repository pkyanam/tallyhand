import { withApiRequestCache } from "@/lib/auth/request-cache";
import { getServerProvider } from "@/server/provider";
import { requireApiOrSession } from "../../_lib/sync-auth";
import { badRequest, noContent, notFound, ok } from "@/server/http";
import { withIdempotency } from "../../_lib/idempotency";
import { invoicePatchSchema } from "@/server/validation";
import { withInvoiceLinks } from "@/server/invoice-links";
import { invoiceTotals } from "@/core/invoice";
import { priceLine } from "@/core/pricing";
import { newId } from "@/core/id";
import type { Invoice, InvoiceLineItem } from "@/core/entities";
import { deleteDraftInvoice, updateInvoiceWithinLock } from "@/core/billing-workflows";
import { assertDeletable } from "@/core/billing-rules";
import { withBillingErrors } from "../_lib/billing-errors";
import { isDryRun } from "../../_lib/query";

export const runtime = "nodejs";

async function GETHandler(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const params = await ctx.params;
  const authErr = await requireApiOrSession(req);
  if (authErr) return authErr;
  const invoice = await getServerProvider().getInvoice(params.id);
  if (!invoice) return notFound("invoice");
  return ok(await withInvoiceLinks(invoice));
}

async function PATCHHandler(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const params = await ctx.params;
  const authErr = await requireApiOrSession(req);
  if (authErr) return authErr;
  return withIdempotency(req, async () => {
    const provider = getServerProvider();
    const existing = await provider.getInvoice(params.id);
    if (!existing) return notFound("invoice");
    const body: unknown = await req.json().catch(() => null);
    const parsed = invoicePatchSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Invalid invoice patch", parsed.error.issues);
    }
    if (parsed.data.clientId) {
      const client = await provider.getClient(parsed.data.clientId);
      if (!client) return notFound(`client "${parsed.data.clientId}"`);
    }
    if (parsed.data.status !== undefined && parsed.data.status !== "draft") {
      // Status is a lifecycle transition, not a field edit: flipping to
      // "sent" via PATCH would skip marking source tasks/expenses billed.
      // The one exception is the revise step: `{ "status": "draft" }`, alone.
      return badRequest(
        "Change status via POST /invoices/{id}/send and /invoices/{id}/paid, not PATCH",
      );
    }
    if ((parsed.data.dueDate ?? existing.dueDate) < (parsed.data.issueDate ?? existing.issueDate)) return badRequest("dueDate must be >= issueDate");
    const { lineItems, ...rest } = parsed.data;
    let patch: Partial<Invoice> = rest;
    if (lineItems) {
      // Normalize partial line items into full InvoiceLineItems and keep
      // totals consistent unless the caller supplied them explicitly.
      const items: InvoiceLineItem[] = lineItems.map((li) => ({
        id: li.id ?? newId("li"),
        description: li.description,
        quantity: li.quantity,
        rate: li.rate,
        amount: li.amount ?? priceLine(li),
        ...(li.markupPercent != null ? { markupPercent: li.markupPercent } : {}),
        sourceType: li.sourceType ?? "manual",
        ...(li.sourceId ? { sourceId: li.sourceId } : {}),
        // Per-line tax passes through (PATCH never stamps settings defaults).
        ...(li.taxRate != null ? { taxRate: li.taxRate } : {}),
        ...(li.taxLabel ? { taxLabel: li.taxLabel } : {}),
      }));
      patch = { ...invoiceTotals(items), ...rest, lineItems: items };
    }
    return withBillingErrors(async () => {
      const reEnable = existing.cloudLinkEnabled === false && patch.cloudLinkEnabled === true;
      if (reEnable) delete patch.cloudLinkEnabled;
      await updateInvoiceWithinLock(provider, params.id, patch);
      if (reEnable) {
        // Revoke the old links before sharing is allowed again.
        const { getShareDeps } = await import("@/lib/share/server-deps");
        const { disableInvoiceLinks } = await import("@/lib/share/invoice-links");
        await disableInvoiceLinks(getShareDeps(), existing.id);
        await provider.updateInvoice(existing.id, { cloudLinkEnabled: true });
      }
      const updated = await provider.getInvoice(params.id);
      return updated ? ok(await withInvoiceLinks(updated, parsed.data.cloudLinkEnabled !== undefined)) : notFound("invoice");
    });
  });
}

async function DELETEHandler(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const params = await ctx.params;
  const authErr = await requireApiOrSession(req, { preview: true });
  if (authErr) return authErr;
  const provider = getServerProvider();
  const existing = await provider.getInvoice(params.id);
  if (!existing) return notFound("invoice");
  return withBillingErrors(async () => {
    assertDeletable(existing);
    if (!isDryRun(req)) {
      // Deleting a draft frees the work it held, so it is billable again.
      await deleteDraftInvoice(provider, params.id);
      return noContent();
    }
    const claimedTasks = (await provider.listTasks()).filter((t) => t.invoiceId === params.id);
    const claimedExpenses = (await provider.listExpenses()).filter((e) => e.invoiceId === params.id);
    return ok({
      dryRun: true,
      wouldDelete: {
        entity: "invoice",
        id: existing.id,
        invoiceNumber: existing.invoiceNumber,
        total: existing.total,
        status: existing.status,
      },
      wouldUnclaim: {
        taskIds: claimedTasks.map((t) => t.id),
        expenseIds: claimedExpenses.map((e) => e.id),
      },
    });
  });
}

export const GET = withApiRequestCache(GETHandler);
export const PATCH = withApiRequestCache(PATCHHandler);
export const DELETE = withApiRequestCache(DELETEHandler);
