/**
 * P02 item 3 — one price calculation (M6, M7, M8). Expected values are worked
 * out here in whole cents with BigInt, never with the code under test.
 */
import { describe, expect, it } from "vitest";
import * as cli from "../../cli/src/billing";
import { buildUnbilledLineItems, computeLineItemAmount, invoiceTotals, taskToLineItem } from "./invoice";
import { unbilledByClient } from "./aggregations";
import { summarizeProjects } from "./project-summary";
import { priceTime, TIME_BILLING_RULE } from "./pricing";
import { cardEndOfDay, cardStartOfDay, resolveRate, type RateCard } from "./rate-cards";
import { summarizeWeekTasks } from "./timesheet";
import type { Client, Invoice, InvoiceLineItem, Project, Task } from "./entities";

/** Deterministic PRNG (mulberry32), so a failure can be replayed from its case number. */
function random(seed: number) {
  let a = seed;
  return (max: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % max;
  };
}
/** Round half up, on integers. */
const halfUp = (n: bigint, d: bigint) => (2n * n + d) / (2n * d);
const cents = (dollars: number) => BigInt(Math.round(dollars * 100));

const T = Date.UTC(2026, 8, 21, 14);
const stamp = { createdAt: 0, updatedAt: 0 };
const project: Project = { id: "p", clientId: "c", name: "P", archived: false, ...stamp };
const clientAt = (rate: number): Client => ({ id: "c", name: "C", defaultRate: rate, archived: false, ...stamp });
const task = (id: string, minutes: number): Task =>
  ({ id, projectId: "p", name: "Work", startAt: T, endAt: T + minutes * 60_000, durationMinutes: minutes, tags: [], isBilled: false, ...stamp });
const apiFor = (tasks: Task[], client: Client): cli.BillingApi => ({
  listTasks: async () => tasks, listExpenses: async () => [], listProjects: async () => [project], listClients: async () => [client] });

describe("pricing", () => {
  it("bills twelve 5-minute entries at $100/h within a cent per line of the exact hour (M8)", () => {
    const lines = Array.from({ length: 12 }, (_, i) => taskToLineItem(task(`t${i}`, 5), project, clientAt(100)));
    expect(lines.map((l) => l.amount)).toEqual(Array(12).fill(8.33));
    expect(invoiceTotals(lines).total).toBe(99.96); // $96.00 before
  });

  it("prices every length from 1 to 480 minutes from exact seconds, in the app and the CLI", () => {
    for (const rateCents of [10_000, 3_333, 12_750, 99_999]) {
      for (let minutes = 1; minutes <= 480; minutes++) {
        const expected = Number(halfUp(BigInt(minutes * 60) * BigInt(rateCents), 3600n)) / 100;
        const line = taskToLineItem(task("t", minutes), project, clientAt(rateCents / 100));
        const label = `${minutes}m @ ${rateCents}c`;
        expect(line.amount, label).toBe(expected);
        // Re-pricing the stored line (what the editor does) must not drift.
        expect(computeLineItemAmount(line), label).toBe(expected);
        expect(cli.taskToLineItem(task("t", minutes), project, clientAt(rateCents / 100)).amount, label).toBe(expected);
      }
    }
  });

  it("rounds an exact half cent up, where floating point would round down", () => {
    for (const [q, rate, want] of [[1, 1.005, 1.01], [1.15, 33.3, 38.3], [3, 0.335, 1.01], [0.07, 14.5, 1.02]]) {
      expect(computeLineItemAmount({ id: "l", description: "", quantity: q, rate, amount: 0 }), `${q} x ${rate}`).toBe(want);
      expect(cli.computeLineAmount(q, rate), `cli ${q} x ${rate}`).toBe(want);
    }
  });

  it("agrees between CLI and app, and with integer arithmetic, on 5,000 random invoices (M7)", () => {
    const next = random(20261220);
    const differences: string[] = [];
    for (let n = 0; n < 5000; n++) {
      let subtotal = 0n, tax = 0n;
      const lines: InvoiceLineItem[] = Array.from({ length: 1 + next(8) }, (_, i) => {
        // Rates to 1/10 cent, hours to 1/100, tax to 1/1000 percent.
        const rateMils = next(250_000), quantityHundredths = 1 + next(1600), taxMils = next(4) === 0 ? 0 : next(25_000);
        const quantity = quantityHundredths / 100, rate = rateMils / 1000;
        const amount = halfUp(BigInt(quantityHundredths) * BigInt(rateMils), 1000n);
        subtotal += amount;
        tax += halfUp(amount * BigInt(taxMils), 100_000n);
        const app = computeLineItemAmount({ id: "", description: "", quantity, rate, amount: 0, sourceType: "manual" });
        if (cents(app) !== amount || cli.computeLineAmount(quantity, rate) !== app) differences.push(`case ${n} line ${i}`);
        return { id: `l${i}`, description: "x", quantity, rate, amount: app, sourceType: "manual", ...(taxMils ? { taxRate: taxMils / 1000 } : {}) };
      });
      const app = invoiceTotals(lines), fromCli = cli.invoiceTotals(lines);
      if (app.total !== fromCli.total || app.subtotal !== fromCli.subtotal) differences.push(`case ${n} totals: app ${app.total} cli ${fromCli.total}`);
      if (cents(app.subtotal) !== subtotal || cents(app.total) !== subtotal + tax) differences.push(`case ${n} exact`);
    }
    expect(differences).toEqual([]);
  });

  it("estimates unbilled work at exactly what a draft would charge", () => {
    const client = clientAt(99.99);
    const tasks = [5, 5, 5, 17, 43].map((minutes, i) => task(`t${i}`, minutes));
    const cards: RateCard[] = [{ id: "r", clientId: "c", name: "Card", defaultRate: 123.45, lines: [], effectiveFrom: 0, archived: false, ...stamp }];
    for (const rateCards of [[], cards]) {
      const lines = buildUnbilledLineItems(tasks, [], new Map([["p", project]]), new Map([["c", client]]), rateCards);
      const { total } = invoiceTotals(lines);
      expect(unbilledByClient(tasks, [project], [client], rateCards)[0].amount).toBe(total);
      expect(summarizeWeekTasks(tasks, [project], [client], rateCards).unbilledAmount).toBe(total);
      expect(summarizeProjects([project], [client], tasks, [], rateCards)[0].readyToInvoiceAmount).toBe(total);
    }
  });

  it("leaves work that is on a draft out of the unbilled estimate", () => {
    const draft = { id: "i", status: "draft", lineItems: [{ sourceType: "task", sourceId: "t0" }] } as unknown as Invoice;
    expect(unbilledByClient([task("t0", 60)], [project], [clientAt(100)], [], [draft])).toEqual([]);
  });

  it("can round time to an increment, half up, but does not by default", () => {
    expect(TIME_BILLING_RULE.incrementSeconds).toBe(0);
    expect(priceTime(61, 3600)).toEqual({ seconds: 61, hours: 0.0169, amount: 61 });
    expect(priceTime(540, 100, 360)).toEqual({ seconds: 720, hours: 0.2, amount: 20 });
    expect(priceTime(539, 100, 360).seconds).toBe(360);
  });

  it("covers the whole first and last day of a rate card picked by date", () => {
    const card = { id: "r", clientId: "c", name: "Card", defaultRate: 50, lines: [], archived: false, ...stamp,
      effectiveFrom: cardStartOfDay("2026-03-02"), effectiveTo: cardEndOfDay("2026-03-04") };
    const rateAt = (...at: [number, number, number, number, number]) =>
      resolveRate([card], { clientId: "c", clientDefaultRate: 10 }, new Date(...at).getTime());
    expect([rateAt(2026, 2, 1, 23, 59), rateAt(2026, 2, 2, 0, 0), rateAt(2026, 2, 4, 23, 59), rateAt(2026, 2, 5, 0, 0)]).toEqual([10, 50, 50, 10]);
  });

  it("builds identical unbilled drafts in the CLI and the app", async () => {
    const next = random(7);
    for (let n = 0; n < 200; n++) {
      const client = clientAt(next(30_000) / 100);
      const tasks = Array.from({ length: 1 + next(6) }, (_, i) => task(`t${i}`, 1 + next(600)));
      const app = buildUnbilledLineItems(tasks, [], new Map([["p", project]]), new Map([["c", client]]));
      const built = await cli.buildUnbilledLineItems(apiFor(tasks, client), { clientId: "c" });
      // App lines also carry a generated line id.
      expect(built.lineItems.map((line, i) => ({ id: app[i].id, ...line }))).toEqual(app);
      const [row] = await cli.collectUnbilled(apiFor(tasks, client));
      expect(row.taskAmount).toBe(invoiceTotals(app).total);
    }
  });
});
