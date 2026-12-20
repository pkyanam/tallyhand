/** P02 item 3 — rate cards (M5) and expense markup (M6) on real drafts. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupApiEnv, teardownApiEnv } from "../../_tests/helpers";
import { api, draft, HOUR, seed, seedTask, T0 } from "../../_tests/billing-fixture";
import { getServerProvider } from "@/server/provider";
import * as cli from "../../../../../../cli/src/billing";
import { previewScheduleRun } from "../../_lib/schedule-preview";

let db: string;
beforeEach(() => { db = setupApiEnv(); });
afterEach(() => teardownApiEnv(db));
const DAY = 24 * HOUR;
const card = (clientId: string, extra: object = {}) => getServerProvider().createRateCard!({
  clientId, name: "Card", defaultRate: 175, lines: [], effectiveFrom: T0 - 30 * DAY, ...extra });
async function sweepLines(clientId: string) {
  const { data: s } = await api.createSchedule({ clientId, name: "Sweep", mode: "unbilled", frequency: "monthly", interval: 1, startDate: T0 });
  const preview = await previewScheduleRun(getServerProvider(), (await getServerProvider().getRecurringSchedule(s.id))!);
  const { data: run } = await api.runSchedule(s.id);
  const invoice = (await api.getInvoice(run.invoiceId!)).data;
  expect(preview.estimatedTotal).toBe(invoice.total);
  return invoice;
}
const cliApi = (): cli.BillingApi => {
  const p = getServerProvider();
  return { listTasks: () => p.listTasks(), listExpenses: () => p.listExpenses(), listProjects: () => p.listProjects(),
    listClients: () => p.listClients(true), listInvoices: () => p.listInvoices(), 
    extensionList: async (entity) => { expect(entity).toBe("rate-cards"); return p.listRateCards!(); } };
};

describe("rate cards set the price of new drafts (M5)", () => {
  it("uses the client card instead of the client default, in the sweep, its preview and the CLI", async () => {
    const { clientId, projectId } = await seed(100);
    await card(clientId);
    await seedTask(projectId, 90);
    const { lineItems } = await cli.buildUnbilledLineItems(cliApi(), { clientId });
    expect(lineItems[0]).toMatchObject({ quantity: 1.5, rate: 175, amount: 262.5 });
    expect((await cli.collectUnbilled(cliApi()))[0].taskAmount).toBe(262.5);
    const invoice = await sweepLines(clientId);
    expect(invoice.lineItems[0]).toMatchObject({ rate: 175, amount: 262.5 });
  });

  it("prices each entry by the card in force when the work started", async () => {
    const { clientId, projectId } = await seed(100);
    await card(clientId, { defaultRate: 150, effectiveFrom: T0 - 30 * DAY, effectiveTo: T0 - DAY });
    await card(clientId, { defaultRate: 200, effectiveFrom: T0 });
    await card(clientId, { defaultRate: 999, effectiveFrom: T0 - 30 * DAY, archived: true });
    const at = async (name: string, startAt: number) => seedTask(projectId, 60, { name, startAt, endAt: startAt + HOUR });
    await at("old", T0 - 2 * DAY); await at("gap", T0 - DAY / 2); await at("new", T0);
    const rates = Object.fromEntries((await sweepLines(clientId)).lineItems.map((l) => [l.description, l.rate]));
    expect(rates).toEqual({ old: 150, gap: 100, new: 200 });
  });

  it("follows override, project card, client card, client default — labels first within a card", async () => {
    const { clientId, projectId } = await seed(100);
    const line = (label: string, rate: number) => ({ id: label, label, rate });
    await card(clientId, { defaultRate: 110, lines: [line("Design", 120), line("Support", 125)] });
    await card(clientId, { defaultRate: 130, projectId, lines: [line("Design", 140)] });
    const other = (await api.createProject({ clientId, name: "Other" })).data.id;
    const fixed = (await api.createProject({ clientId, name: "Fixed", rateOverride: 90 })).data.id;
    const add = (name: string, p: string, tags: string[] = []) => seedTask(p, 60, { name, tags });
    await add("project line", projectId, ["design"]); await add("project default", projectId, ["support"]);
    await add("client line", other, ["later", "Support"]); await add("client default", other);
    await add("Design", other); await add("override", fixed, ["design"]);
    const rates = Object.fromEntries((await sweepLines(clientId)).lineItems.map((l) => [l.description, l.rate]));
    expect(rates).toEqual({
      "project line": 140, "project default": 130, "client line": 125, "client default": 110, Design: 120, override: 90 });
  });

  it("treats a zero default as no default, so unmatched work keeps the rate it has without the card", async () => {
    const { clientId, projectId } = await seed(100);
    const line = (label: string, rate: number) => ({ id: label, label, rate });
    await card(clientId, { defaultRate: 0, lines: [line("Design", 200), line("Travel", 0)] });
    await seedTask(projectId, 60, { name: "Design" }); await seedTask(projectId, 60, { name: "Travel" });
    await seedTask(projectId, 60, { name: "Other" });
    const unbilled = (await cli.collectUnbilled(cliApi()))[0];
    const invoice = await sweepLines(clientId);
    const rates = Object.fromEntries(invoice.lineItems.map((l) => [l.description, l.rate]));
    expect(rates).toEqual({ Design: 200, Travel: 0, Other: 100 }); // a line set to 0 still means 0
    expect([invoice.total, unbilled.taskAmount]).toEqual([300, 300]);
  });

  it("passes a zero default on to the next rate in line", async () => {
    const { clientId, projectId } = await seed(100);
    await card(clientId, { defaultRate: 130, effectiveFrom: T0 - 60 * DAY });
    await card(clientId, { defaultRate: 0, effectiveFrom: T0 - 2 * DAY });
    await card(clientId, { defaultRate: 0, projectId, effectiveFrom: T0 - DAY });
    await seedTask(projectId, 60);
    expect((await sweepLines(clientId)).lineItems[0].rate).toBe(130);
  });

  it("never reprices an invoice that already exists", async () => {
    const { clientId, projectId } = await seed(100);
    await seedTask(projectId, 60);
    const invoice = await sweepLines(clientId);
    await api.send(invoice.id);
    const sent = (await api.getInvoice(invoice.id)).data;
    await card(clientId);
    expect((await api.getInvoice(invoice.id)).data).toEqual(sent);
  });
});

describe("expense markup (M6)", () => {
  it("is applied when the invoice is created, exactly as when it is edited", async () => {
    const { clientId } = await seed();
    const line = { description: "Flight", quantity: 1, rate: 100, markupPercent: 20, sourceType: "expense" };
    const { data: inv } = await draft(clientId, [line]);
    expect(inv).toMatchObject({ subtotal: 120, total: 120 });
    const edited = await api.patchInvoice(inv.id, { lineItems: [line] });
    expect(edited.data.lineItems[0].amount).toBe(inv.lineItems[0].amount);
  });
});
