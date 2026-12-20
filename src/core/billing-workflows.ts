/**
 * Invoice workflows over any StorageProvider, enforcing `billing-rules`.
 * Used by the API routes, the recurring schedulers and the browser helpers.
 *
 * Convex repeats every check inside its mutations, so there the checks here
 * only produce a precise message early; Convex also claims and releases work
 * itself. Other databases get these checks and nothing stronger — except
 * SQLite, where one process owns the file and `exclusively` closes the race.
 */
import type { ID, Invoice, InvoiceLineItem, Task, Expense } from "./entities";
import { newInvoicePublicToken } from "./id";
import type { InvoiceCreateInput, StorageProvider } from "./storage";
import {
  allowedEntryPatch, allowedInvoicePatch, assertDeletable, assertEntryRemovable, assertNumberFree,
  assertSourcesAvailable, assertTotalsMatch, billingStateFor, BillingRuleError, entryPatchNeedsHolder, heldEntries, refKey,
  sourceRefs, type EntryKind, type SourceRef,
} from "./billing-rules";

let queue: Promise<unknown> = Promise.resolve();
/** Serialize billing writes for single-process storage; a no-op elsewhere. */
export function exclusively<T>(provider: StorageProvider, work: () => Promise<T>): Promise<T> {
  if (provider.providerName !== "sqlite") return work();
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

const getEntry = (provider: StorageProvider, ref: SourceRef) =>
  ref.kind === "task" ? provider.getTask(ref.id) : provider.getExpense(ref.id);

async function loadEntries(provider: StorageProvider, refs: SourceRef[]) {
  const entries = new Map<string, Task | Expense>();
  for (const ref of refs) {
    const entry = entries.has(refKey(ref)) ? undefined : await getEntry(provider, ref);
    if (entry) entries.set(refKey(ref), entry);
  }
  return entries;
}

async function assertAvailable(provider: StorageProvider, refs: SourceRef[], invoiceId: ID | undefined, invoices: Invoice[]) {
  if (refs.length === 0) return;
  assertSourcesAvailable(refs, invoiceId, invoices, await loadEntries(provider, refs));
}

/** Take back entries still marked for `invoiceId` that it no longer lists. Convex already did. */
async function releaseEntries(provider: StorageProvider, invoiceId: ID, stillListed: InvoiceLineItem[] = []) {
  if (provider.providerName === "convex") return;
  const keep = new Set(sourceRefs(stillListed).map(refKey));
  const held = heldEntries(await provider.listInvoices(), invoiceId);
  for (const t of await provider.listTasks())
    if (t.invoiceId === invoiceId && !keep.has(`task:${t.id}`)) await provider.updateTask(t.id, billingStateFor(held.get(`task:${t.id}`)));
  for (const e of await provider.listExpenses())
    if (e.invoiceId === invoiceId && !keep.has(`expense:${e.id}`)) await provider.updateExpense(e.id, billingStateFor(held.get(`expense:${e.id}`)));
}

/** The next number from settings that no invoice uses yet. */
async function nextFreeNumber(provider: StorageProvider, invoices: Invoice[]): Promise<string> {
  const taken = new Set(invoices.map((i) => i.invoiceNumber.trim()));
  for (let attempt = 0; attempt < 1000; attempt++) {
    const number = await provider.assignNextInvoiceNumber();
    if (!taken.has(number.trim())) return number;
  }
  throw new BillingRuleError("Could not find a free invoice number. Change the next number in Settings.");
}

/** Create a draft after checking its number, totals and the work it lists. */
export function createDraftInvoice(
  provider: StorageProvider,
  input: Omit<InvoiceCreateInput, "invoiceNumber"> & { invoiceNumber?: string },
): Promise<Invoice> {
  return exclusively(provider, async () => {
    const invoices = await provider.listInvoices();
    assertTotalsMatch(input.lineItems, input);
    const given = input.invoiceNumber?.trim();
    if (given) assertNumberFree(invoices, given);
    await assertAvailable(provider, sourceRefs(input.lineItems), undefined, invoices);
    return provider.createInvoice({ ...input, invoiceNumber: given || (await nextFreeNumber(provider, invoices)) });
  });
}

/** Edit an invoice within its lock. Returns false when nothing needed writing. */
export function updateInvoiceWithinLock(
  provider: StorageProvider,
  id: ID,
  patch: Partial<Invoice>,
): Promise<boolean> {
  return exclusively(provider, async () => {
    const existing = await provider.getInvoice(id);
    if (!existing) throw Object.assign(new Error("invoice not found"), { status: 404 });
    const allowed = allowedInvoicePatch(existing, patch);
    if (Object.keys(allowed).length === 0) return false;
    if (allowed.invoiceNumber !== undefined || allowed.lineItems) {
      const invoices = await provider.listInvoices();
      if (allowed.invoiceNumber !== undefined) {
        allowed.invoiceNumber = allowed.invoiceNumber.trim();
        if (allowed.invoiceNumber !== existing.invoiceNumber.trim()) assertNumberFree(invoices, allowed.invoiceNumber, id);
      }
      if (allowed.lineItems) {
        const before = new Set(sourceRefs(existing.lineItems).map(refKey));
        const refs = sourceRefs(allowed.lineItems), seen = new Set<string>();
        // Entries already on this invoice only need checking if listed twice now.
        await assertAvailable(provider, refs.filter((ref) => {
          const repeated = seen.has(refKey(ref)); seen.add(refKey(ref));
          return repeated || !before.has(refKey(ref));
        }), id, invoices);
        if (seen.size !== refs.length) assertSourcesAvailable(refs, id, [], new Map());
      }
    }
    await provider.updateInvoice(id, allowed);
    if (allowed.lineItems) await releaseEntries(provider, id, allowed.lineItems);
    return true;
  });
}

/** Put a sent invoice back to draft so it can be corrected and sent again. */
export async function reviseSentInvoice(provider: StorageProvider, id: ID): Promise<void> {
  await updateInvoiceWithinLock(provider, id, { status: "draft" });
}

/** Everything that must hold before an invoice goes out. Throws otherwise. */
export async function assertSendable(provider: StorageProvider, invoice: Invoice): Promise<void> {
  if (invoice.status === "paid") {
    throw new BillingRuleError("Invoice is already paid — it cannot go back to sent", 409, { id: invoice.id, status: invoice.status });
  }
  if (invoice.status === "sent") return;
  const refs = sourceRefs(invoice.lineItems);
  if (refs.length > 0) await assertAvailable(provider, refs, invoice.id, await provider.listInvoices());
}

/**
 * Send a draft. Sending an invoice that is already sent changes nothing.
 * Returns true only when this call moved it from draft to sent.
 */
export function sendInvoice(provider: StorageProvider, id: ID): Promise<boolean> {
  return exclusively(provider, async () => {
    const invoice = await provider.getInvoice(id);
    if (!invoice) throw Object.assign(new Error("invoice not found"), { status: 404 });
    await assertSendable(provider, invoice);
    if (invoice.status !== "draft") return false;
    if (!invoice.publicToken && invoice.cloudLinkEnabled !== false) {
      await provider.updateInvoice(id, { publicToken: newInvoicePublicToken() });
    }
    await provider.markInvoiceSent(invoice);
    return true;
  });
}

/** Delete a draft and free the work it held. */
export function deleteDraftInvoice(provider: StorageProvider, id: ID): Promise<void> {
  return exclusively(provider, async () => {
    const invoice = await provider.getInvoice(id);
    if (!invoice) return;
    assertDeletable(invoice);
    await provider.removeInvoice(id);
    await releaseEntries(provider, id);
  });
}

// -- entries -----------------------------------------------------------------

/** The invoice holding an entry, or undefined. */
export async function holderOf(provider: StorageProvider, ref: SourceRef): Promise<Invoice | undefined> {
  return heldEntries(await provider.listInvoices()).get(refKey(ref));
}

/** New entries start unbilled unless an invoice already lists them. */
export async function assertEntryCreatable(
  provider: StorageProvider, kind: EntryKind, input: { id?: ID; isBilled?: boolean; invoiceId?: ID },
): Promise<void> {
  if (!input.isBilled && !input.invoiceId) return;
  const holder = input.id ? await holderOf(provider, { kind, id: input.id }) : undefined;
  allowedEntryPatch(kind, undefined, { isBilled: input.isBilled, invoiceId: input.invoiceId }, holder);
}

/** The part of an entry edit that its invoice allows. Throws when locked. */
export async function checkedEntryPatch<P extends object>(
  provider: StorageProvider, kind: EntryKind, existing: Task | Expense, patch: P,
): Promise<P> {
  if (!entryPatchNeedsHolder(existing, patch)) return patch;
  return allowedEntryPatch(kind, existing, patch, await holderOf(provider, { kind, id: existing.id }));
}

export async function assertEntryDeletable(provider: StorageProvider, kind: EntryKind, entry: Task | Expense): Promise<void> {
  assertEntryRemovable(kind, entry, await holderOf(provider, { kind, id: entry.id }));
}
