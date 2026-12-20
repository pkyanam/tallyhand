/** Reminder history is not part of what a client pays, and no ordinary edit can write it. */
import { expect, it } from "vitest";
import { allowedInvoicePatch } from "./billing-rules";
import type { Invoice } from "./entities";
import { invoiceFingerprint, snapshotInvoice } from "./financial/snapshot";

const invoice: Invoice = { id: "i", clientId: "c", invoiceNumber: "SYN-1", issueDate: 1, dueDate: 2, status: "sent", subtotal: 100, total: 100,
  lineItems: [{ id: "a", description: "Work", quantity: 1, rate: 100, amount: 100, sourceType: "manual" }], createdAt: 1, updatedAt: 2 };
const history = { reminderLog: [{ reminderDay: 7, sentAt: 3 }], lateFeeApplications: [{ appliedAt: 3, amount: 5 }], overdueNotifiedAt: 3 };

it("gives an invoice the same payment snapshot with and without history, and a new one when the total changes", () => {
  expect(snapshotInvoice({ ...invoice, ...history })).toEqual(snapshotInvoice(invoice));
  // App versions that cannot see the history fingerprint everything they do see.
  expect(snapshotInvoice({ ...invoice, ...history }).fingerprint).toBe(invoiceFingerprint(invoice));
  expect(snapshotInvoice({ ...invoice, total: 125 }).fingerprint).not.toBe(snapshotInvoice(invoice).fingerprint);
});

it("refuses an edit that writes history or adds a late fee, on a draft too, and accepts history sent back unchanged", () => {
  const fee = { id: "f", description: "Late fee", quantity: 1, rate: 25, amount: 25, sourceType: "manual" as const };
  const addFee = { lineItems: [...invoice.lineItems, fee], subtotal: 125, total: 125, lateFeeApplications: [{ appliedAt: 1, amount: 25 }] };
  for (const status of ["draft", "sent"] as const)
    for (const patch of [...Object.entries(history).map(([key, value]) => ({ [key]: value })), addFee])
      expect(() => allowedInvoicePatch({ ...invoice, status }, patch)).toThrow(/only by a reminder run/);
  expect(allowedInvoicePatch({ ...invoice, ...history, status: "draft" }, { ...history, notes: "x" })).toMatchObject({ notes: "x" });
});
