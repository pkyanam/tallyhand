// @vitest-environment jsdom
/** Reminder and late-fee history survives storage, so a second run neither repeats a reminder nor charges again. */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { runDunning } from "@/server/dunning";
import { DEFAULT_SETTINGS } from "@/core/entities";
import { pluginRegistry } from "@/plugins";
import { BACKENDS } from "./every-backend";

const DAY = 86_400_000;
const DUE = Date.UTC(2026, 8, 1);
const settings = { ...DEFAULT_SETTINGS, dunning: { enabled: true, reminderDays: [7, 14], escalatingTone: true,
  lateFee: { enabled: true, type: "flat" as const, amount: 25, graceDays: 5, recurring: "once" as const } } };
// Postgres and Neon have no columns for this history; see the A1 report.
const KEEPS_HISTORY = BACKENDS.filter(([name]) => name !== "postgres" && name !== "neon");

describe.each(KEEPS_HISTORY)("overdue history on %s", (_name, open) => {
  let announced = 0;
  beforeEach(() => { announced = 0; pluginRegistry.emit = (async () => { announced++; }) as typeof pluginRegistry.emit; });
  const sent = async () => {
    const provider = await open();
    const client = await provider.createClient({ name: "Synthetic Co" });
    const invoice = await provider.createInvoice({ clientId: client.id, invoiceNumber: "S-1", issueDate: DUE - DAY, dueDate: DUE, status: "draft",
      lineItems: [{ id: "li", description: "Work", quantity: 1, rate: 100, amount: 100, sourceType: "manual" }], subtotal: 100, total: 100 });
    await provider.markInvoiceSent(invoice);
    return { provider, id: invoice.id };
  };

  it("records a run and does not repeat it", async () => {
    const { provider, id } = await sent();
    const first = await runDunning(provider, settings, { now: DUE + 8 * DAY });
    expect([first.reminders.length, first.lateFees.length, first.newlyOverdue.length, announced]).toEqual([1, 1, 1, 1]);
    const after = (await provider.getInvoice(id))!;
    expect(after).toMatchObject({ status: "sent", total: 125, reminderLog: [{ reminderDay: 7, sentAt: DUE + 8 * DAY }],
      lateFeeApplications: [{ appliedAt: DUE + 8 * DAY, amount: 25 }], overdueNotifiedAt: DUE + 8 * DAY });

    const again = await runDunning(provider, settings, { now: DUE + 9 * DAY });
    expect([again.reminders.length, again.lateFees.length, again.newlyOverdue.length, announced]).toEqual([0, 0, 0, 1]);
    expect(await provider.getInvoice(id)).toEqual(after);

    await runDunning(provider, settings, { now: DUE + 15 * DAY });
    const later = (await provider.getInvoice(id))!;
    expect(later.reminderLog?.map((r) => r.reminderDay)).toEqual([7, 14]);
    expect(later.total).toBe(125);
  });

  it("keeps history supplied when an invoice is created", async () => {
    const provider = await open();
    const history = { reminderLog: [{ reminderDay: 7, sentAt: 1 }], lateFeeApplications: [{ appliedAt: 2, amount: 5 }], overdueNotifiedAt: 3 };
    const created = await provider.createInvoice({ clientId: "c", invoiceNumber: "S-2", issueDate: 1, dueDate: 2, status: "draft", lineItems: [], subtotal: 0, total: 0, ...history });
    expect(await provider.getInvoice(created.id)).toMatchObject(history);
  });
});
