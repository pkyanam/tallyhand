/**
 * Invoice and billing lock rules — pure, and shared by the API routes, the
 * Convex mutations and the browser helpers so every surface agrees.
 *
 * - Paid invoices never change. Sent invoices change only after an explicit
 *   revise step (status back to "draft", on its own).
 * - A time entry or expense sits on at most one non-void invoice. The
 *   invoices themselves are the truth about who holds an entry; `invoiceId`
 *   and `isBilled` on the entry only mirror that.
 * - Billed flags therefore change only to agree with the holding invoice.
 *
 * Refusals throw BillingRuleError with a message safe to show a user.
 */
import type { Expense, Invoice, InvoiceLineItem, Settings, Task } from "./entities";
import { heldEntries, isRunning, refKey, sourceRefs, type EntryKind, type SourceRef } from "./billable-work";
import { invoiceFingerprint } from "./financial/snapshot";
import { formatInvoiceNumber, invoiceTotals } from "./invoice";

export { heldEntries, refKey, sourceRefs, type EntryKind, type SourceRef };

export class BillingRuleError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 = 409,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "BillingRuleError";
  }
}

type Entry = Pick<Task | Expense, "id" | "isBilled" | "invoiceId"> & { endAt?: number };

const ENTRY_LABEL: Record<EntryKind, string> = { task: "time entry", expense: "expense" };
const same = (a: unknown, b: unknown) =>
  a === b || (a == null && b == null) || invoiceFingerprint(a) === invoiceFingerprint(b);

/** What an entry should say about its billing, given the invoice that holds it (if any). */
export const billingStateFor = (holder: Invoice | undefined): { isBilled: boolean; invoiceId: string | undefined } =>
  ({ isBilled: holder !== undefined && holder.status !== "draft", invoiceId: holder?.id });

// -- invoice content ---------------------------------------------------------

/** One step that works for a person, an agent and an API caller alike. */
const REVISE_STEP =
  'To revise an invoice, choose Revise on its page, or set only status to "draft" (update_invoice, or PATCH /invoices/{id}).';
const paidMessage = (invoice: Invoice) =>
  `Invoice ${invoice.invoiceNumber} is paid and locked. Create a new invoice for any correction.`;
const sentMessage = (invoice: Invoice) =>
  `Invoice ${invoice.invoiceNumber} has been sent and is locked. Revise it before editing, then send it again. ${REVISE_STEP}`;

/** How to take an entry off the invoice that holds it, which depends on that invoice's status. */
const howToFree = (kind: EntryKind, holder: Invoice): string => {
  if (holder.status === "draft") return "Remove its line from that draft first.";
  if (holder.status === "sent") return `Revise that invoice and remove its line first. ${REVISE_STEP}`;
  return `That invoice is paid, so this ${ENTRY_LABEL[kind]} stays on it. Bill any correction as a manual line on a new invoice.`;
};

/** Fields that are not part of the billed document. */
const UNLOCKED_FIELDS = new Set(["cloudLinkEnabled", "publicToken", "reminderLog", "overdueNotifiedAt"]);
/** Never editable; dropped the way the storage providers already drop them. */
const IGNORED_FIELDS = new Set(["id", "createdAt", "manualPaymentAssertion"]);

const near = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) < 0.005;

/** The automatic late fee appends one line and records it; nothing else moves. */
function isLateFeeAppend(existing: Invoice, patch: Partial<Invoice>): boolean {
  const { lineItems, subtotal, total, lateFeeApplications } = patch;
  const expected = new Set(["lineItems", "subtotal", "total", "lateFeeApplications", "updatedAt"]);
  const before = existing.lineItems.length;
  return Object.keys(patch).every((key) => expected.has(key)) && Array.isArray(lineItems) && Array.isArray(lateFeeApplications)
    && lineItems.length === before + 1 && same(lineItems.slice(0, before), existing.lineItems)
    && lineItems[before].sourceType !== "task" && lineItems[before].sourceType !== "expense"
    && lateFeeApplications.length === (existing.lateFeeApplications?.length ?? 0) + 1
    && near(subtotal, existing.subtotal + lineItems[before].amount)
    && near(total, existing.total + lineItems[before].amount);
}

/** Caller-supplied totals must be what the lines add up to. */
export function assertTotalsMatch(lineItems: InvoiceLineItem[], given: { subtotal?: number; total?: number }): void {
  const actual = invoiceTotals(lineItems);
  for (const field of ["subtotal", "total"] as const) {
    const value = given[field];
    if (value !== undefined && Math.abs(value - actual[field]) > 0.000001) {
      throw new BillingRuleError(`${field} must equal the invoice lines (${actual[field].toFixed(2)})`, 400);
    }
  }
}

/**
 * Check a patch against an invoice's lock and return the part that may be
 * written. Throws when the patch would change a locked invoice, or would move
 * the status anywhere but sent → draft (the revise step).
 */
export function allowedInvoicePatch(existing: Invoice, patch: Partial<Invoice>): Partial<Invoice> {
  const clean = Object.fromEntries(
    Object.entries(patch).filter(([key]) => !IGNORED_FIELDS.has(key))) as Partial<Invoice>;
  const isDraft = existing.status === "draft";
  const changed = Object.entries(clean).filter(([key, value]) =>
    key !== "updatedAt" && !UNLOCKED_FIELDS.has(key) && !same(value, existing[key as keyof Invoice]));

  const lateFee = existing.status === "sent" && isLateFeeAppend(existing, clean);
  if (!isDraft && changed.length > 0) {
    if (existing.status === "paid") throw new BillingRuleError(paidMessage(existing), 409, { id: existing.id, status: existing.status });
    const revising = changed.length === 1 && clean.status === "draft";
    if (!revising && !lateFee) {
      throw new BillingRuleError(sentMessage(existing), 409, { id: existing.id, status: existing.status });
    }
  }
  if (isDraft && clean.status !== undefined && clean.status !== "draft") {
    throw new BillingRuleError("Change status through the send and paid actions, not an edit", 400);
  }
  if (!lateFee && (clean.lineItems || clean.subtotal !== undefined || clean.total !== undefined)) {
    // Unchanged stored totals are fine even on old invoices that never matched.
    const moved = (field: "subtotal" | "total") =>
      clean.lineItems && !same(clean.lineItems, existing.lineItems) || !same(clean[field], existing[field]);
    assertTotalsMatch(clean.lineItems ?? existing.lineItems, {
      ...(clean.subtotal !== undefined && moved("subtotal") ? { subtotal: clean.subtotal } : {}),
      ...(clean.total !== undefined && moved("total") ? { total: clean.total } : {}),
    });
  }
  if (isDraft) return clean;
  // Nothing but real changes reaches a locked record — not even a timestamp.
  const keep = new Set([...changed.map(([key]) => key), ...UNLOCKED_FIELDS]);
  return Object.fromEntries(Object.entries(clean).filter(([key]) => keep.has(key))) as Partial<Invoice>;
}

export function assertDeletable(invoice: Invoice): void {
  if (invoice.status !== "draft") {
    throw new BillingRuleError(`Only draft invoices can be deleted (this one is "${invoice.status}"). ${
      invoice.status === "sent" ? `Revise it first, then delete it. ${REVISE_STEP}` : "Paid invoices are kept."}`, 409,
      { id: invoice.id, status: invoice.status });
  }
}

export function assertNumberFree(invoices: Invoice[], invoiceNumber: string, exceptInvoiceId?: string): void {
  const wanted = invoiceNumber.trim();
  if (invoices.some((i) => i.id !== exceptInvoiceId && i.invoiceNumber.trim() === wanted)) {
    throw new BillingRuleError(`Invoice number ${wanted} is already used. Choose a different number.`, 409, { invoiceNumber: wanted });
  }
}

/**
 * The next automatic number that no invoice uses, and the settings to store once
 * it is taken. Storage must read `invoices`, create the invoice and write these
 * settings in one transaction: then no two invoices share a number, and a
 * refused invoice uses none up.
 */
export function nextInvoiceNumber(settings: Settings, invoices: Pick<Invoice, "invoiceNumber">[]): { invoiceNumber: string; settings: Settings } {
  const used = new Set(invoices.map((i) => i.invoiceNumber.trim()));
  let next = settings.invoice.nextNumber;
  // Each step passes a used number, so this ends after at most one step per invoice.
  while (used.has(formatInvoiceNumber(settings.invoice.numberPrefix, next).trim())) next++;
  return {
    invoiceNumber: formatInvoiceNumber(settings.invoice.numberPrefix, next),
    settings: { ...settings, invoice: { ...settings.invoice, nextNumber: next + 1 } },
  };
}

// -- claims ------------------------------------------------------------------

/** Check that `refs` can go on invoice `invoiceId`. `entries` holds the stored records that still exist. */
export function assertSourcesAvailable(
  refs: SourceRef[],
  invoiceId: string | undefined,
  invoices: Invoice[],
  entries: Map<string, Entry>,
): void {
  const held = heldEntries(invoices, invoiceId);
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = refKey(ref), label = ENTRY_LABEL[ref.kind], details = { sourceType: ref.kind, sourceId: ref.id };
    if (seen.has(key)) throw new BillingRuleError(`The same ${label} is on this invoice more than once.`, 409, details);
    seen.add(key);
    const holder = held.get(key);
    if (holder) {
      throw new BillingRuleError(
        `This ${label} is already on invoice ${holder.invoiceNumber} (${holder.status}). ${howToFree(ref.kind, holder)}`,
        409, { ...details, invoiceId: holder.id });
    }
    const entry = entries.get(key);
    if (ref.kind === "task" && entry && isRunning(entry)) {
      throw new BillingRuleError("This time entry is still running. Stop the timer before billing it.", 409, details);
    }
    if (entry?.isBilled && (!invoiceId || entry.invoiceId !== invoiceId)) {
      throw new BillingRuleError(`This ${label} is already marked as billed.`, 409, details);
    }
  }
}

// -- entries -----------------------------------------------------------------

const LOCKED_ENTRY_FIELDS: Record<EntryKind, string[]> = {
  task: ["projectId", "startAt", "endAt", "durationMinutes"],
  expense: ["projectId", "clientId", "date", "amount"],
};

/** True when a patch needs the holding invoice looked up before it is safe. */
export function entryPatchNeedsHolder(existing: Entry, patch: object): boolean {
  return existing.isBilled || Boolean(existing.invoiceId) || "isBilled" in patch || "invoiceId" in patch;
}

/**
 * Check an edit to an entry against the invoice that holds it, and return the
 * patch to write. Pass `existing` as undefined for a new entry.
 */
export function allowedEntryPatch<P extends object>(
  kind: EntryKind,
  existing: (Entry & object) | undefined,
  patch: P,
  holder: Invoice | undefined,
): P {
  const label = ENTRY_LABEL[kind];
  const current = (existing ?? { isBilled: false }) as Record<string, unknown>;
  const next = patch as Record<string, unknown>;
  const changes = (key: string) => key in next && next[key] !== undefined && !same(next[key], current[key]);

  // A timer still running is never locked: it must always be possible to stop it.
  const running = kind === "task" && existing !== undefined && isRunning(existing);
  if (holder && holder.status !== "draft" && !running && LOCKED_ENTRY_FIELDS[kind].some(changes)) {
    throw new BillingRuleError(
      `This ${label} is on invoice ${holder.invoiceNumber} (${holder.status}), so its ${
        kind === "task" ? "time and project" : "amount and client"} are locked. ${
        holder.status === "paid" ? "The invoice is paid and cannot be changed."
          : `To correct it, revise the invoice, change this ${label}, then edit its line on the invoice too, because the line does not follow the ${label}. ${REVISE_STEP}`}`,
      409, { invoiceId: holder.id, status: holder.status });
  }

  const cleared = "invoiceId" in next && next.invoiceId === undefined && current.invoiceId != null;
  if (!changes("isBilled") && !changes("invoiceId") && !cleared) return patch;
  const isBilled = next.isBilled ?? current.isBilled;
  const invoiceId = "invoiceId" in next ? next.invoiceId : current.invoiceId;
  if (holder && isBilled && invoiceId === holder.id) return patch;
  // No invoice holds it: unmarking is safe, and also drops a dead invoice link.
  if (!holder && !isBilled && !changes("invoiceId")) return { ...patch, isBilled: false, invoiceId: undefined };
  throw new BillingRuleError(
    `Billed status changes only through an invoice. ${holder
      ? `This ${label} is on invoice ${holder.invoiceNumber} (${holder.status}). ${
        holder.status === "draft" && next.isBilled ? "Send that invoice to mark it billed." : howToFree(kind, holder)}`
      : `Add this ${label} to an invoice and send it instead.`}`,
    409, holder ? { invoiceId: holder.id } : undefined);
}

export function assertEntryRemovable(kind: EntryKind, entry: Entry, holder: Invoice | undefined): void {
  if (!holder && !entry.isBilled) return;
  throw new BillingRuleError(
    holder
      ? `This ${ENTRY_LABEL[kind]} is on invoice ${holder.invoiceNumber} (${holder.status}), so it cannot be deleted. ${howToFree(kind, holder)}`
      : `This ${ENTRY_LABEL[kind]} is marked as billed. Unmark it before deleting it.`,
    409, { id: entry.id, invoiceId: entry.invoiceId });
}
