// Pure invoice domain helpers live in core; re-exported here so existing
// `@/lib/invoice-helpers` imports keep working.
export * from "@/core/invoice";

import { getStorageProvider } from "./db/repos";
import { pluginRegistry } from "@/plugins/registry";
import { createDraftInvoice, reviseSentInvoice, sendInvoice, updateInvoiceWithinLock } from "@/core/billing-workflows";
import type { Invoice } from "@/core/entities";
import type { InvoiceCreateInput } from "@/core/storage";

/**
 * Storage-backed operations, programmed against the active StorageProvider.
 * Hook emission for invoice lifecycle events happens here, next to the
 * operation (task/expense hooks live in the repos layer).
 */
export async function assignNextInvoiceNumber(): Promise<string> {
  return getStorageProvider().assignNextInvoiceNumber();
}

/** Signed in, the server enforces the billing rules; stored in this browser, we must. */
const serverEnforced = () => getStorageProvider().providerName === "rest";

/** Create a draft. Omit `invoiceNumber` to take the next free one. */
export async function createInvoiceDraft(
  input: Omit<InvoiceCreateInput, "invoiceNumber"> & { invoiceNumber?: string },
): Promise<Invoice> {
  const provider = getStorageProvider();
  if (!serverEnforced()) return createDraftInvoice(provider, input);
  return provider.createInvoice({ ...input, invoiceNumber: input.invoiceNumber || (await provider.assignNextInvoiceNumber()) });
}

/** Save edits; refused when the invoice is sent or paid. */
export async function saveInvoice(id: string, patch: Partial<Invoice>): Promise<void> {
  const provider = getStorageProvider();
  if (serverEnforced()) await provider.updateInvoice(id, patch);
  else await updateInvoiceWithinLock(provider, id, patch);
}

/** Put a sent invoice back to draft so it can be corrected and sent again. */
export async function reviseInvoice(id: string): Promise<void> {
  const provider = getStorageProvider();
  if (serverEnforced()) await provider.updateInvoice(id, { status: "draft" });
  else await reviseSentInvoice(provider, id);
}

export async function markInvoiceSent(invoice: Invoice): Promise<void> {
  const provider = getStorageProvider();
  if (serverEnforced()) await provider.markInvoiceSent(invoice);
  else await sendInvoice(provider, invoice.id);
  const updated = await provider.getInvoice(invoice.id);
  await pluginRegistry.emit(
    "onInvoiceSent",
    updated ?? { ...invoice, status: "sent" as const },
  );
}

export async function markInvoicePaid(invoiceId: string): Promise<void> {
  const provider = getStorageProvider();
  if (!serverEnforced() && (await provider.getInvoice(invoiceId))?.status === "draft") {
    throw new Error("Invoice must be sent before it can be marked paid");
  }
  await provider.markInvoicePaid(invoiceId);
  const updated = await provider.getInvoice(invoiceId);
  if (updated) {
    await pluginRegistry.emit("onInvoicePaid", updated);
  }
}
