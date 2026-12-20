// @vitest-environment jsdom
/** The runner itself: hooks, scoping, and storage that cannot keep history. Rules: src/app/api/v1/_tests/overdue-runs.test.ts. */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Invoice } from "@/core/entities";
import type { StorageProvider } from "@/core/storage";
import { BACKENDS } from "@/lib/db/every-backend";
import { pluginRegistry, type Plugin } from "@/plugins";
import { settingsRevision } from "@/core/settings";
import type { StorageProvider as SavingProvider } from "@/core/storage";
/** A save based on a fresh read, as every careful client makes it. */
const fresh = async (provider: SavingProvider, patch: Parameters<SavingProvider["updateSettings"]>[0]) =>
  provider.updateSettings({ ...patch, revision: await settingsRevision(await provider.getSettings()) });
import { runDunning } from "./dunning";

const DAY = 86_400_000;
const NOW = new Date("2026-09-26T12:00:00Z").getTime();

const seenOverdue: Invoice[] = [];
const capturePlugin: Plugin = {
  manifest: { name: "test-dunning-capture", version: "0.0.0", description: "test" },
  activate(ctx) { ctx.hooks.on("onInvoiceOverdue", (invoice) => { seenOverdue.push(invoice); }); },
};
beforeEach(() => { pluginRegistry.register(capturePlugin); vi.useFakeTimers({ toFake: ["Date"], now: NOW - 40 * DAY }); });
afterEach(() => { seenOverdue.length = 0; pluginRegistry.unregister("test-dunning-capture"); vi.useRealTimers(); });

async function sent(provider: StorageProvider, invoiceNumber: string, send = true) {
  const invoice = await provider.createInvoice({ clientId: "client_1", invoiceNumber, issueDate: NOW - 40 * DAY, dueDate: NOW - 10 * DAY, status: "draft",
    lineItems: [{ id: "li", description: "Work", quantity: 1, rate: 1000, amount: 1000, sourceType: "manual" }], subtotal: 1000, total: 1000 });
  if (send) await provider.markInvoiceSent(invoice);
  return invoice.id;
}
const run = async (provider: StorageProvider, opts: { now: number; dryRun?: boolean; invoiceIds?: string[] }) => {
  vi.setSystemTime(opts.now); // Convex does not accept a later date than its own clock
  return runDunning(provider, await provider.getSettings(), opts);
};
const opened = async (name: string) => BACKENDS.find(([n]) => n === name)![1]();

describe.each(["sqlite", "convex"])("runDunning on %s", (name) => {
  it("does nothing when reminders are turned off", async () => {
    const provider = await opened(name), id = await sent(provider, "S-1");
    await fresh(provider, { dunning: { enabled: false } });
    expect(await run(provider, { now: NOW })).toMatchObject({ enabled: false, reminders: [], invoices: [], notice: expect.stringContaining("turned off") });
    expect((await provider.getInvoice(id))?.overdueNotifiedAt).toBeUndefined();
  });

  it("announces a newly overdue invoice once, and not in a preview", async () => {
    const provider = await opened(name), id = await sent(provider, "S-1");
    expect((await run(provider, { now: NOW - 9 * DAY, dryRun: true })).newlyOverdue).toHaveLength(1);
    expect(seenOverdue).toHaveLength(0);
    for (const now of [NOW - 9 * DAY, NOW - 9 * DAY, NOW]) await run(provider, { now });
    expect(seenOverdue.map((i) => i.id)).toEqual([id]);
    expect(await provider.getInvoice(id)).toMatchObject({ overdueNotifiedAt: NOW - 9 * DAY, reminderLog: [{ reminderDay: 7, sentAt: NOW }] });
  });

  it("ignores drafts, and scopes to invoiceIds when given", async () => {
    const provider = await opened(name);
    await sent(provider, "S-draft", false);
    const one = await sent(provider, "S-1"), two = await sent(provider, "S-2");
    expect(await run(provider, { now: NOW - 9 * DAY, invoiceIds: [two] })).toMatchObject({ invoicesChecked: 1, invoices: [{ invoiceId: two }] });
    expect((await provider.getInvoice(one))?.overdueNotifiedAt).toBeUndefined();
    expect((await run(provider, { now: NOW })).invoicesChecked).toBe(2);
  });
});

describe.each(["postgres", "neon"])("runDunning on %s, which cannot keep the history", (name) => {
  it("lists what is due every time, records nothing and never charges", async () => {
    const provider = await opened(name), id = await sent(provider, "S-1"), before = await provider.getInvoice(id);
    await fresh(provider, { dunning: { lateFee: { enabled: true, type: "flat", amount: 25, graceDays: 1 } } });
    for (let i = 0; i < 2; i++) {
      const report = await run(provider, { now: NOW });
      expect(report).toMatchObject({ lateFees: [], reminders: [{ reminderDay: 7 }],
        invoices: [{ invoiceId: id, remindersRecorded: [], lateFee: 0, total: 1000, skipped: [{ reason: "history_not_kept" }] }] });
    }
    expect(await provider.getInvoice(id)).toEqual(before);
  });
});
