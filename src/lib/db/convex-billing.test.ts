/// <reference types="vite/client" />
/** P02 — invoice locks and atomic claims inside Convex mutations, as a signed-in browser could call them. */
import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../../../convex/schema";
import { api } from "../../../convex/_generated/api";

const modules = import.meta.glob("../../../convex/**/*.{ts,js}");
const userId = "owner";
const HOUR = 3_600_000;
const line = (sourceId: string, sourceType = "task") =>
  ({ id: `li_${sourceId}`, description: "Work", quantity: 1, rate: 100, amount: 100, sourceType, sourceId });

async function setup() {
  const t = convexTest(schema, modules).withIdentity({ subject: userId, role: "member" });
  const m = api.tally;
  await t.mutation(m.clientsCreate, { userId, id: "c", name: "Synthetic", defaultRate: 100 });
  await t.mutation(m.projectsCreate, { userId, id: "p", clientId: "c", name: "Project" });
  const task = (id: string, extra: object = {}) =>
    t.mutation(m.tasksCreate, { userId, id, projectId: "p", name: id, startAt: HOUR, endAt: 2 * HOUR, durationMinutes: 60, tags: [], ...extra });
  const invoice = (id: string, lineItems: object[], extra: object = {}) =>
    t.mutation(m.invoicesCreate, {
      userId, id, clientId: "c", invoiceNumber: `N-${id}`, issueDate: 1, dueDate: 2, status: "draft", lineItems,
      subtotal: 100 * lineItems.length, total: 100 * lineItems.length, ...extra });
  const getTask = (id: string) => t.query(m.tasksGet, { userId, id });
  const getInvoice = (id: string) => t.query(m.invoicesGet, { userId, id });
  const patchInvoice = (id: string, patch: object) => t.mutation(m.invoicesUpdate, { userId, id, patch });
  const patchTask = (id: string, patch: object) => t.mutation(m.tasksUpdate, { userId, id, patch });
  const send = (invoiceId: string) => t.mutation(m.markInvoiceSent, { userId, invoiceId });
  const pay = (invoiceId: string) => t.mutation(m.markInvoicePaid, { userId, invoiceId });
  const revision = () => t.query(api.workspace.revision, { userId });
  return { t, m, task, invoice, getTask, getInvoice, patchInvoice, patchTask, send, pay, revision };
}
const refused = async (p: Promise<unknown>, pattern: RegExp) => {
  const error = await p.then(() => undefined, (e: unknown) => e as { data?: unknown; message: string });
  expect(error, "expected the mutation to be refused").toBeDefined();
  expect(`${JSON.stringify(error!.data ?? "")} ${error!.message}`).toMatch(pattern);
};

describe("Convex invoice claims", () => {
  it("claims the work when the draft is created and refuses a second invoice without writing anything", async () => {
    const x = await setup();
    await x.task("a"); await x.task("b");
    await x.invoice("one", [line("a")]);
    expect(await x.getTask("a")).toMatchObject({ isBilled: false, invoiceId: "one" });
    const before = await x.revision();
    await refused(x.invoice("two", [line("b"), line("a")]), /already on invoice N-one/);
    expect(await x.getInvoice("two")).toBeNull();
    expect((await x.getTask("b"))?.invoiceId).toBeUndefined();
    expect(await x.revision()).toBe(before);
  });

  it("lets exactly one of several concurrent creates win", async () => {
    const x = await setup(); await x.task("a");
    const results = await Promise.allSettled(["one", "two", "three"].map((id) => x.invoice(id, [line("a")])));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await x.t.query(x.m.invoicesList, { userId })).toHaveLength(1);
  });

  it("covers expenses, repeated lines and duplicate numbers", async () => {
    const x = await setup(); await x.task("a");
    await x.t.mutation(x.m.expensesCreate, { userId, id: "e", clientId: "c", date: 1, amount: 100, category: "Travel" });
    await x.invoice("one", [line("e", "expense")]);
    expect(await x.t.query(x.m.expensesGet, { userId, id: "e" })).toMatchObject({ invoiceId: "one", isBilled: false });
    await refused(x.invoice("two", [line("e", "expense")]), /already on invoice/);
    await refused(x.invoice("two", [line("a"), line("a")]), /more than once/);
    await refused(x.invoice("two", [], { invoiceNumber: "N-one" }), /already used/);
    await refused(x.invoice("two", [], { status: "paid" }), /draft/);
  });

  it("claims added lines and releases removed ones in the same edit", async () => {
    const x = await setup(); await x.task("a"); await x.task("b"); await x.task("c");
    await x.invoice("one", [line("a")]); await x.invoice("other", [line("c")]);
    await x.patchInvoice("one", { lineItems: [line("b")], subtotal: 100, total: 100 });
    expect((await x.getTask("a"))?.invoiceId).toBeUndefined();
    expect((await x.getTask("b"))?.invoiceId).toBe("one");
    await refused(x.patchInvoice("one", { lineItems: [line("c")], subtotal: 100, total: 100 }), /already on invoice N-other/);
    expect((await x.getTask("b"))?.invoiceId).toBe("one");
  });

  it("removes drafts only, and frees their work completely", async () => {
    const x = await setup(); await x.task("a");
    await x.invoice("one", [line("a")]);
    await x.patchTask("a", { isBilled: true, invoiceId: "one" }); // what the recurring run does
    await x.t.mutation(x.m.invoicesRemove, { userId, id: "one" });
    const freed = await x.getTask("a");
    expect(freed).toMatchObject({ isBilled: false });
    expect(freed).not.toHaveProperty("invoiceId");
    await x.invoice("two", [line("a")]); await x.send("two");
    await refused(x.t.mutation(x.m.invoicesRemove, { userId, id: "two" }), /Only draft/);
  });
});

describe("Convex locks", () => {
  it("refuses every content change to a paid invoice", async () => {
    const x = await setup();
    await x.invoice("one", [{ id: "li_m", description: "Work", quantity: 1, rate: 100, amount: 100, sourceType: "manual" }]);
    await refused(x.pay("one"), /must be sent/);
    await x.send("one"); await x.pay("one");
    const before = await x.getInvoice("one");
    for (const patch of [{ total: 1, subtotal: 1 }, { lineItems: [] }, { status: "draft" }, { status: "sent" }, { notes: "x" }, { dueDate: 9 }])
      await refused(x.patchInvoice("one", patch), /paid and locked/);
    await refused(x.send("one"), /paid/);
    expect(await x.getInvoice("one")).toEqual(before);
    await x.patchInvoice("one", { cloudLinkEnabled: false });
    expect(await x.getInvoice("one")).toMatchObject({ cloudLinkEnabled: false, status: "paid", total: 100 });
  });

  it("revises a sent invoice explicitly and never sets sent or paid through an edit", async () => {
    const x = await setup(); await x.task("a"); await x.invoice("one", [line("a")]);
    await refused(x.patchInvoice("one", { status: "paid" }), /status/i);
    await refused(x.patchInvoice("one", { status: "sent" }), /status/i);
    await refused(x.patchInvoice("one", { total: 9999 }), /total must equal/);
    await x.send("one");
    await refused(x.patchInvoice("one", { notes: "x" }), /has been sent and is locked/);
    await x.patchInvoice("one", { status: "draft" });
    await x.patchInvoice("one", { notes: "x" });
    expect(await x.getInvoice("one")).toMatchObject({ status: "draft", notes: "x" });
  });

  it("treats a repeated send as a no-op, so a collection revision stays valid", async () => {
    const x = await setup(); await x.task("a"); await x.invoice("one", [line("a")]);
    await x.send("one");
    const first = await x.getInvoice("one");
    await new Promise((r) => setTimeout(r, 5));
    await x.send("one");
    expect(await x.getInvoice("one")).toEqual(first);
    expect(await x.getTask("a")).toMatchObject({ isBilled: true, invoiceId: "one" });
  });

  it("locks billed entries and their flags against direct calls", async () => {
    const x = await setup(); await x.task("a"); await x.task("free");
    await refused(x.patchTask("free", { isBilled: true }), /only through an invoice/);
    await refused(x.task("new", { isBilled: true }), /only through an invoice/);
    await x.invoice("one", [line("a")]); await x.send("one");
    await refused(x.patchTask("a", { isBilled: false }), /only through an invoice/);
    await refused(x.patchTask("a", { durationMinutes: 1 }), /locked/);
    await refused(x.t.mutation(x.m.tasksRemove, { userId, id: "a" }), /on invoice N-one/);
    await x.patchTask("a", { notes: "fine" });
    expect(await x.getTask("a")).toMatchObject({ notes: "fine", isBilled: true, invoiceId: "one", durationMinutes: 60 });
    await x.t.mutation(x.m.expensesCreate, { userId, id: "e", clientId: "c", date: 1, amount: 100, category: "Travel" });
    await x.invoice("two", [line("e", "expense")]); await x.send("two");
    await refused(x.t.mutation(x.m.expensesUpdate, { userId, id: "e", patch: { amount: 1 } }), /locked/);
    await refused(x.t.mutation(x.m.expensesRemove, { userId, id: "e" }), /on invoice N-two/);
  });

  it("never bills a running timer, but always lets it stop", async () => {
    const x = await setup(); await x.task("live", { endAt: 0, durationMinutes: 0 }); await x.task("a");
    await refused(x.invoice("one", [line("live")]), /still running/);
    await x.invoice("one", [line("a")]);
    await refused(x.patchInvoice("one", { lineItems: [line("a"), line("live")], subtotal: 200, total: 200 }), /still running/);
    await x.patchTask("a", { endAt: 0 });
    await refused(x.send("one"), /still running/);
    await x.patchTask("a", { endAt: 2 * HOUR });
    await x.send("one");
    expect(await x.getInvoice("one")).toMatchObject({ status: "sent" });
  });

  it("keeps one owner's invoices out of another owner's checks", async () => {
    const base = convexTest(schema, modules);
    for (const owner of ["owner", "other"]) {
      const t = base.withIdentity({ subject: owner, role: "member" });
      await t.mutation(api.tally.invoicesCreate, { userId: owner, id: "same", clientId: "c", invoiceNumber: "N-1", issueDate: 1, dueDate: 2,
        status: "draft", lineItems: [line("same-task")], subtotal: 100, total: 100 });
    }
    expect(await base.run((ctx) => ctx.db.query("invoices").collect())).toHaveLength(2);
  });
});
