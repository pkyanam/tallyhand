import type { Invoice } from "@/core/entities";
import { getShareDeps } from "@/lib/share/server-deps";
import { invoiceLinks, disableInvoiceLinks, type CreateLink } from "@/lib/share/invoice-links";

/** Preserve the saved invoice even if the optional hosted sharing service is unavailable. */
export async function withInvoiceLinks(invoice: Invoice, create: CreateLink = false) {
  const authenticatedPdfPath = `/api/v1/invoices/${encodeURIComponent(invoice.id)}/pdf`;
  if (invoice.cloudLinkEnabled === false && !create) return { ...invoice, shareUrl: null, pdfUrl: null, authenticatedPdfPath };
  try {
    const deps = getShareDeps();
    if (create && invoice.cloudLinkEnabled === false) await disableInvoiceLinks(deps, invoice.id);
    return { ...invoice, ...await invoiceLinks(deps, invoice, create), authenticatedPdfPath };
  } catch {
    return { ...invoice, shareUrl: null, pdfUrl: null, authenticatedPdfPath,
      sharingWarning: "Cloud links unavailable; check hosted sharing configuration or retry enabling its link." };
  }
}

/**
 * Links for the response to a send. The client should first see an invoice when
 * it goes from draft to sent (`justSent`), so only that step creates its link,
 * and never for a private invoice or one whose link the owner revoked.
 */
export async function withLinksOnSend(invoice: Invoice, justSent: boolean) {
  const wanted = invoice.cloudLinkEnabled !== false;
  const result = await withInvoiceLinks(invoice, justSent && wanted ? "unless-revoked" : false);
  if (!wanted || result.shareUrl || "sharingWarning" in result) return result;
  return { ...result, sharingWarning: "Sending created no public link, because an earlier one was revoked or the invoice was already sent. "
    + "To create one, set cloudLinkEnabled to true with update_invoice or PATCH /invoices/{id}." };
}
