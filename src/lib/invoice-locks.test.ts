// @vitest-environment jsdom
/** P02 item 1 — the same locks when data lives only in this browser (Dexie, no server to enforce them). */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { dexieStorageProvider } from "@/lib/db/dexie-provider";
import { setStorageProvider } from "@/lib/db/repos";
import { createInvoiceDraft, markInvoicePaid, markInvoiceSent, reviseInvoice, saveInvoice } from "./invoice-helpers";

const p = dexieStorageProvider;
const line = (id: string) => ({ id: `li_${id}`, description: "Work", quantity: 1, rate: 100, amount: 100, sourceType: "task" as const, sourceId: id });
const draft = (id: string, extra = {}) => createInvoiceDraft({
  clientId: "c", issueDate: 1, dueDate: 2, status: "draft", lineItems: [line(id)], subtotal: 100, total: 100, ...extra });

beforeEach(() => setStorageProvider(p));
describe("browser-stored invoices", () => {
  it("bills an entry once and locks the invoice through send, revise and paid", async () => {
    const task = await p.createTask({ projectId: "p", name: "Work", startAt: 1, endAt: 3_600_001 });
    const inv = await draft(task.id);
    await expect(draft(task.id)).rejects.toThrow(`already on invoice ${inv.invoiceNumber}`);
    await expect(draft("none", { invoiceNumber: inv.invoiceNumber })).rejects.toThrow("already used");
    await expect(markInvoicePaid(inv.id)).rejects.toThrow("must be sent");
    expect(inv.publicToken).toBeUndefined();
    await markInvoiceSent(inv);
    expect((await p.getInvoice(inv.id))!.publicToken).toBeTruthy(); // the browser-only link appears on send
    await expect(saveInvoice(inv.id, { notes: "x" })).rejects.toThrow("has been sent and is locked");
    await reviseInvoice(inv.id);
    await saveInvoice(inv.id, { notes: "x" });
    await markInvoiceSent(inv);
    await markInvoicePaid(inv.id);
    await expect(saveInvoice(inv.id, { notes: "y" })).rejects.toThrow("paid and locked");
    await expect(reviseInvoice(inv.id)).rejects.toThrow("paid and locked");
    expect(await p.getInvoice(inv.id)).toMatchObject({ status: "paid", notes: "x" });
    expect(await p.getTask(task.id)).toMatchObject({ isBilled: true, invoiceId: inv.id });
  });
});
