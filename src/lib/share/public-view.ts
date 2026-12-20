/**
 * The ONLY shapes a share-link visitor may receive.
 *
 * `resolveShareToken` returns the owner's raw records for trusted server code
 * (payments, the PDF renderer). Nothing from it may be serialized to a visitor
 * directly: not in a JSON response, and not as a prop of a client component,
 * because Next.js writes those props into the page source.
 *
 * Every field below is copied by name and checked by type, so a column added to
 * a record later, or an unexpected value inside a stored snapshot, stays
 * private until someone adds it here on purpose.
 */
import { billingEmailDisplay } from "@/core/billing-emails";
import { DEFAULT_SETTINGS, type Invoice, type InvoiceLineItem, type Settings } from "@/core/entities";
import { invoicePdfModel } from "@/components/invoices/invoice-pdf-model";
import type { ResolvedShare } from "./service";

export interface PublicInvoiceLine {
  description?: string;
  quantity?: number;
  rate?: number;
  amount?: number;
  taxRate?: number;
}

/** Seller identity, limited to what the invoice PDF prints in its header. */
export interface PublicSeller {
  name?: string;
  ownerName?: string;
  address?: string;
  email?: string;
  taxId?: string;
  taxIdLabel?: string;
}

export interface PublicInvoice {
  invoiceNumber: string;
  documentType: string;
  status: string;
  issueDate?: number;
  dueDate: number;
  currency: string;
  lineItems: PublicInvoiceLine[];
  subtotal?: number;
  taxes: Array<{ label: string; amount: number }>;
  total: number;
  /** The invoice's own note, printed on the PDF. Never the client record's notes. */
  notes?: string;
  seller: PublicSeller | null;
  client: { name: string } | null;
}

export interface PublicTimesheet {
  client: { name: string } | null;
  weekStartMs: number;
  currency: string;
  tasks: Array<{ name: string; date: number; durationMinutes: number }>;
  totals: { minutes: number; amount: number };
  approved: boolean;
}

export interface PublicEstimate {
  title?: string;
  clientName?: string;
  validUntil?: number;
  notes?: string;
  total?: number;
  lineItems: Array<Omit<PublicInvoiceLine, "taxRate">>;
}

export type PublicShare =
  | { type: "invoice"; expiresAt: number; invoice: PublicInvoice }
  | { type: "timesheet"; expiresAt: number; timesheet: PublicTimesheet }
  | { type: "estimate"; expiresAt: number; estimate: PublicEstimate };

const DAY_MS = 24 * 60 * 60 * 1000;

// Snapshots are stored JSON of unknown shape: anything that is not the
// expected primitive is dropped, never passed through.
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;
const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};

function publicLine(raw: unknown): Omit<PublicInvoiceLine, "taxRate"> {
  const line = record(raw);
  return {
    description: text(line.description),
    quantity: num(line.quantity),
    rate: num(line.rate),
    amount: num(line.amount),
  };
}

function namedClient(raw: unknown): { name: string } | null {
  const name = text(record(raw).name);
  return name ? { name } : null;
}

function publicInvoice(
  invoice: NonNullable<ResolvedShare["invoice"]>,
  settings: Settings | undefined,
): PublicInvoice {
  const lines = Array.isArray(invoice.lineItems) ? invoice.lineItems : [];
  // Typed copy of only the inputs the shared display model needs, so the page
  // and the PDF agree on labels and tax rows.
  const printable = {
    lineItems: lines.map((raw) => {
      const line = record(raw);
      return {
        id: "",
        description: "",
        quantity: 0,
        rate: 0,
        amount: num(line.amount) ?? 0,
        taxRate: num(line.taxRate),
        taxLabel: text(line.taxLabel),
      } satisfies InvoiceLineItem;
    }),
    subtotal: num(invoice.subtotal) ?? 0,
    total: num(invoice.total) ?? 0,
    currency: text(invoice.currency) ?? "USD",
    taxRegion: invoice.taxRegion === "EU" || invoice.taxRegion === "US" ? invoice.taxRegion : undefined,
    invoiceType: text(invoice.invoiceType),
    sellerTaxId: text(invoice.sellerTaxId),
    sellerTaxIdLabel: text(invoice.sellerTaxIdLabel),
    sellerEmailVisible: invoice.sellerEmailVisible !== false,
  } as Invoice;
  const business = { ...DEFAULT_SETTINGS.business, ...settings?.business };
  const model = invoicePdfModel(printable, {
    ...DEFAULT_SETTINGS,
    business,
    invoice: { ...DEFAULT_SETTINGS.invoice, ...settings?.invoice },
  });
  const seller: PublicSeller = {
    name: text(business.name),
    ownerName: text(business.ownerName),
    address: text(business.address),
    email: model.showSellerEmail ? text(billingEmailDisplay(business)) : undefined,
    taxId: model.sellerTaxId ?? undefined,
    taxIdLabel: model.sellerTaxId ? model.sellerTaxIdLabel : undefined,
  };
  return {
    invoiceNumber: text(invoice.invoiceNumber) ?? "",
    documentType: model.documentType,
    status: text(invoice.status) ?? "",
    issueDate: num(invoice.issueDate),
    dueDate: num(invoice.dueDate) ?? 0,
    currency: printable.currency as string,
    lineItems: lines.map((raw) => ({ ...publicLine(raw), taxRate: num(record(raw).taxRate) })),
    subtotal: model.hasTaxRows ? model.subtotal : num(invoice.subtotal),
    taxes: model.taxGroups.map((group) => ({ label: group.label, amount: group.tax })),
    // The stored total is the amount the pay button collects.
    total: printable.total,
    notes: text(invoice.notes),
    seller: Object.values(seller).some((value) => value !== undefined) ? seller : null,
    client: namedClient(invoice.client),
  };
}

function publicTimesheet(sheet: NonNullable<ResolvedShare["timesheet"]>): PublicTimesheet {
  return {
    client: namedClient(sheet.client),
    weekStartMs: sheet.weekStartMs,
    currency: sheet.currency,
    tasks: sheet.tasks.map((task) => ({
      name: task.name,
      // Day only. Midday of the entry's day within the shared week: the time of
      // day the work happened is not shown to the client, so it is not sent.
      date:
        sheet.weekStartMs +
        Math.floor((task.startAt - sheet.weekStartMs) / DAY_MS) * DAY_MS +
        DAY_MS / 2,
      durationMinutes: task.durationMinutes,
    })),
    totals: { minutes: sheet.totals.minutes, amount: sheet.totals.amount },
    approved: sheet.approved,
  };
}

function publicEstimate(estimate: NonNullable<ResolvedShare["estimate"]>): PublicEstimate {
  return {
    title: text(estimate.title),
    clientName: text(estimate.clientName),
    validUntil: num(estimate.validUntil),
    notes: text(estimate.notes),
    total: num(estimate.total),
    lineItems: Array.isArray(estimate.lineItems) ? estimate.lineItems.map(publicLine) : [],
  };
}

/** Reduce a resolved share to what its visitor may see. */
export function toPublicShare(resolved: ResolvedShare): PublicShare {
  const expiresAt = resolved.link.expiresAt;
  if (resolved.invoice)
    return { type: "invoice", expiresAt, invoice: publicInvoice(resolved.invoice, resolved.settings) };
  if (resolved.timesheet)
    return { type: "timesheet", expiresAt, timesheet: publicTimesheet(resolved.timesheet) };
  if (resolved.estimate)
    return { type: "estimate", expiresAt, estimate: publicEstimate(resolved.estimate) };
  throw Object.assign(new Error("Unsupported share link"), { status: 404 });
}

/** Statuses whose messages this codebase writes for visitors (202: payment pending). */
const VISITOR_STATUSES = new Set([202, 404, 409, 410]);

/**
 * Error text safe to show a visitor. Anything else (database, configuration or
 * payment-provider failures) is logged and replaced by `fallback`.
 */
export function publicShareError(err: unknown, fallback: string): { status: number; message: string } {
  const raw = err instanceof Error ? (err as { status?: unknown }).status : undefined;
  const status = typeof raw === "number" && raw >= 200 && raw <= 599 ? raw : 500;
  if (err instanceof Error && VISITOR_STATUSES.has(status)) return { status, message: err.message };
  console.error("[tallyhand] share request failed:", err instanceof Error ? err.message : "unknown error");
  return { status, message: fallback };
}
