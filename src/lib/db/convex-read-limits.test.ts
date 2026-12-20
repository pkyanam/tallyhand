/// <reference types="vite/client" />
/** P02 review B1: one record's lookup must not read the whole account. */
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../../../convex/_generated/api";
import { convexTestWithReadCost } from "./convex-read-cost";

const modules = import.meta.glob("../../../convex/**/*.{ts,js}");
const userId = "owner";
const m = api.tally;
const HOUR = 3_600_000;
let restore = () => {};
afterEach(() => restore());

const line = (sourceId: string, sourceType = "task") =>
  ({ id: `li_${sourceId}`, description: "Work", quantity: 1, rate: 100, amount: 100, sourceType, sourceId });

/** An account with this much history, inserted directly so setup costs nothing. */
async function account(size: { tasks?: number; expenses?: number; receiptKb?: number; links?: number }) {
  const meter = convexTestWithReadCost(modules);
  restore = meter.restore;
  const at = { userId, createdAt: 1, updatedAt: 1 };
  const chunks = (n = 0) => Array.from({ length: Math.ceil(n / 100) }, (_, c) =>
    Array.from({ length: Math.min(100, n - c * 100) }, (_, i) => c * 100 + i));
  for (const ids of chunks(size.tasks)) await meter.t.run(async (ctx) => {
    for (const i of ids) await ctx.db.insert("tasks", {
      ...at, id: `t${i}`, projectId: `p${i % 10}`, name: "Work", startAt: HOUR, endAt: 2 * HOUR, durationMinutes: 60, tags: [], isBilled: false });
  });
  for (let i = 0; i < (size.expenses ?? 0); i++) await meter.t.run(async (ctx) => {
    await ctx.db.insert("expenses", { ...at, id: `e${i}`, clientId: "c", date: 1, amount: 100, category: "Travel",
      isBilled: false, receiptB64: "A".repeat((size.receiptKb ?? 0) * 1024) });
  });
  for (const ids of chunks(size.links)) await meter.t.run(async (ctx) => {
    for (const i of ids) {
      await ctx.db.insert("shareLinks", { ...at, id: `s${i}`, type: "invoice", target: {}, expiresAt: 9 });
      await ctx.db.insert("apiTokens", { userId, id: `k${i}`, name: "Key", tokenHash: `h${i}`, prefix: "x", createdAt: 1 });
      await ctx.db.insert("timesheetApprovals", { userId, id: `a${i}`, shareLinkId: `s${i}`, clientId: "c", weekStartMs: 1, approvedAt: 1 });
      await ctx.db.insert("projects", { ...at, id: `p${i}`, clientId: `c${i}`, name: "P", archived: false });
      await ctx.db.insert("retainers", { ...at, id: `r${i}`, clientId: `c${i}`, name: "R", type: "prepaid-hours", amountCents: 1, startDate: 1, status: "active" });
      await ctx.db.insert("recurringSchedules", { ...at, id: `q${i}`, clientId: `c${i}`, name: "Q", mode: "fixed", frequency: "monthly",
        interval: 1, lineItems: [], startDate: 1, nextRunAt: 1, occurrences: 0, status: "active" });
      await ctx.db.insert("invoices", { ...at, id: `i${i}`, clientId: "c", invoiceNumber: `I-${i}`, issueDate: 1, dueDate: 2,
        status: "draft", lineItems: [], subtotal: 0, total: 0, publicToken: `pub${i}` });
    }
  });
  const t = meter.t.withIdentity({ subject: userId, role: "member" });
  const create = (id: string, lineItems: object[]) => t.mutation(m.invoicesCreate, {
    userId, id, clientId: "c", invoiceNumber: `N-${id}`, issueDate: 1, dueDate: 2, status: "draft", lineItems,
    subtotal: 100 * lineItems.length, total: 100 * lineItems.length });
  const send = (invoiceId: string) => t.mutation(m.markInvoiceSent, { userId, invoiceId });
  return { ...meter, t, create, send };
}
const lines = (n: number, kind = "task") => Array.from({ length: n }, (_, i) => line(`${kind[0]}${i}`, kind));

describe("Convex read limits", () => {
  it.each([[300, 60], [2000, 10]])("creates and sends an invoice with %i entries in the account and %i lines", async (tasks, n) => {
    const x = await account({ tasks });
    await x.create("one", lines(n));
    await x.send("one");
    expect(await x.t.query(m.tasksGet, { userId, id: "t0" })).toMatchObject({ isBilled: true, invoiceId: "one" });
    await x.t.mutation(m.invoicesUpdate, { userId, id: "one", patch: { status: "draft" } });
    await x.send("one"); // a revised invoice can be sent again
  }, 60_000);

  it("is not stopped by large receipts on other expenses", async () => {
    const x = await account({ expenses: 12, receiptKb: 300 });
    await x.create("one", lines(3, "expense"));
    await x.send("one");
  }, 60_000);

  it("reads the same number of records however much history there is", async () => {
    const reads = async (tasks: number) => {
      const x = await account({ tasks });
      const counted = [
        await x.readsOf(() => x.create("one", lines(5))),
        await x.readsOf(() => x.send("one")),
        await x.readsOf(() => x.t.mutation(m.tasksUpdate, { userId, id: "t9", patch: { notes: "n" } })),
        await x.readsOf(() => x.t.query(m.tasksGet, { userId, id: "t9" })),
      ];
      x.restore();
      return counted;
    };
    const small = await reads(10);
    expect(small.at(-1)).toBe(1); // the counter itself works
    expect(await reads(200)).toEqual(small);
  }, 60_000);

  it("looks up by project, client, link and token through the whole index", async () => {
    const x = await account({ tasks: 100, links: 100 });
    const calls: [string, number, () => Promise<unknown>][] = [
      ["tasksListByProject", 10, () => x.t.query(m.tasksListByProject, { userId, projectId: "p1" })],
      ["projectsListByClient", 1, () => x.t.query(m.projectsListByClient, { userId, clientId: "c1" })],
      ["recurringListByClient", 1, () => x.t.query(m.recurringListByClient, { userId, clientId: "c1" })],
      ["retainersListByClient", 1, () => x.t.query(m.retainersListByClient, { userId, clientId: "c1" })],
      ["invoicesGetByPublicToken", 1, () => x.t.query(m.invoicesGetByPublicToken, { userId, token: "pub1" })],
      ["approvalsListByLink", 1, () => x.t.query(m.approvalsListByLink, { userId, shareLinkId: "s1" })],
      // Mutations also read the account's one revision record (none exists before the first).
      ["shareRevoke", 1, () => x.t.mutation(m.shareRevoke, { userId, id: "s1" })],
      ["apiTokensRevoke", 2, () => x.t.mutation(m.apiTokensRevoke, { userId, id: "k1" })],
      ["approvalRecord", 2, () => x.t.mutation(m.approvalRecord, { userId, id: "a", shareLinkId: "s1", clientId: "c", weekStartMs: 1 })],
    ];
    const seen: Record<string, number> = {};
    for (const [name, , call] of calls) seen[name] = await x.readsOf(call);
    expect(seen).toEqual(Object.fromEntries(calls.map(([name, n]) => [name, n])));
  }, 60_000);
});
