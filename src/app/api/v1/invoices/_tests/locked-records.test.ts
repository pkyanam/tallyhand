/** P02 item 1 — locked records stay locked (M2, M3, M4, M12) through the API on SQLite. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupApiEnv, teardownApiEnv } from "../../_tests/helpers";
import { api, draft, HOUR, seed, seedTask, T0, taskLine } from "../../_tests/billing-fixture";

let db: string;
beforeEach(() => { db = setupApiEnv(); });
afterEach(() => teardownApiEnv(db));

const REVISE_STEP = 'To revise an invoice, choose Revise on its page, or set only status to "draft" (update_invoice, or PATCH /invoices/{id}).';

describe("invoice locks (M3)", () => {
  it("refuses to rewrite a paid invoice and leaves it untouched", async () => {
    const { clientId } = await seed();
    const { data: inv } = await draft(clientId, [{ description: "Work", quantity: 1, rate: 100 }]);
    await api.send(inv.id);
    await api.paid(inv.id);
    const before = (await api.getInvoice(inv.id)).data;
    for (const patch of [
      { lineItems: [{ description: "x", quantity: 1, rate: 1 }], total: 9999 },
      { total: 9999 }, { notes: "changed" }, { invoiceNumber: "OTHER" }, { currency: "EUR" },
      { status: "draft" }, { updatedAt: 5, clientId: (await seed()).clientId },
    ]) {
      const r = await api.patchInvoice(inv.id, patch);
      expect(r.status, JSON.stringify(patch)).toBe(409);
      expect(r.error?.message).toBe(`Invoice ${inv.invoiceNumber} is paid and locked. Create a new invoice for any correction.`);
    }
    expect((await api.getInvoice(inv.id)).data).toEqual(before);
  });

  it("needs an explicit revise step before a sent invoice can change", async () => {
    const { clientId } = await seed();
    const { data: inv } = await draft(clientId, [{ description: "Work", quantity: 1, rate: 100 }]);
    await api.send(inv.id);
    const edit = { lineItems: [{ description: "Work", quantity: 2, rate: 100 }] };
    const refused = await api.patchInvoice(inv.id, edit);
    expect(refused.status).toBe(409);
    expect(refused.error?.message).toBe(
      `Invoice ${inv.invoiceNumber} has been sent and is locked. Revise it before editing, then send it again. ${REVISE_STEP}`);
    // Revising and editing in one request would hide the step.
    expect((await api.patchInvoice(inv.id, { status: "draft", ...edit })).status).toBe(409);
    expect((await api.getInvoice(inv.id)).data).toMatchObject({ status: "sent", total: 100 });

    const revised = await api.patchInvoice(inv.id, { status: "draft" });
    expect(revised).toMatchObject({ status: 200, data: { status: "draft", total: 100 } });
    expect((await api.patchInvoice(inv.id, edit)).data.total).toBe(200);
    expect((await api.send(inv.id)).data).toMatchObject({ status: "sent", total: 200 });
  });

  it("still lets a locked invoice change its public-link preference and accept an unchanged resend", async () => {
    const { clientId } = await seed();
    const { data: inv } = await draft(clientId, [{ description: "Work", quantity: 1, rate: 100 }]);
    await api.send(inv.id); await api.paid(inv.id);
    const r = await api.patchInvoice(inv.id, { cloudLinkEnabled: false, total: 100, lineItems: inv.lineItems });
    expect(r).toMatchObject({ status: 200, data: { cloudLinkEnabled: false, status: "paid", total: 100 } });
  });

  it("rejects totals that do not match the lines, on create and on edit", async () => {
    const { clientId } = await seed();
    const line = { description: "Work", quantity: 1, rate: 1 };
    expect((await draft(clientId, [line], { total: 9999 })).status).toBe(400);
    expect((await draft(clientId, [line], { subtotal: 2 })).status).toBe(400);
    const { data: inv } = await draft(clientId, [line], { subtotal: 1, total: 1 });
    const r = await api.patchInvoice(inv.id, { total: 9999 });
    expect(r.status).toBe(400);
    expect(r.error?.message).toBe("total must equal the invoice lines (1.00)");
    expect((await api.patchInvoice(inv.id, { lineItems: [line], subtotal: 7 })).status).toBe(400);
    expect((await api.getInvoice(inv.id)).data.total).toBe(1);
  });
});

describe("one entry, one invoice (M2)", () => {
  it("refuses a second invoice for the same time entry and names the first", async () => {
    const { clientId, projectId } = await seed();
    const task = await seedTask(projectId);
    const { data: first } = await draft(clientId, [taskLine(task.id)]);
    const second = await draft(clientId, [taskLine(task.id)]);
    expect(second.status).toBe(409);
    expect(second.error?.message).toBe(`This time entry is already on invoice ${first.invoiceNumber} (draft). Remove its line from that draft first.`);
    await api.send(first.id);
    expect((await draft(clientId, [taskLine(task.id)])).status).toBe(409);
    expect((await api.getTask(task.id)).data.invoiceId).toBe(first.id);
  });

  it("applies to expenses, to repeated lines and to lines added by an edit", async () => {
    const { clientId, projectId } = await seed();
    const { data: exp } = await api.createExpense({ clientId, date: T0, amount: 40, category: "Travel" });
    const line = { description: "Travel", quantity: 1, rate: 40, sourceType: "expense", sourceId: exp.id };
    expect((await draft(clientId, [line, line])).status).toBe(409);
    expect((await draft(clientId, [line])).status).toBe(201);
    const { data: other } = await draft(clientId, [taskLine((await seedTask(projectId)).id)]);
    expect((await api.patchInvoice(other.id, { lineItems: [line] })).status).toBe(409);
  });

  it("creates only one invoice when two requests race for the same entry", async () => {
    const { clientId, projectId } = await seed();
    const task = await seedTask(projectId);
    const statuses = (await Promise.all([1, 2, 3].map(() => draft(clientId, [taskLine(task.id)])))).map((r) => r.status);
    expect(statuses.sort()).toEqual([201, 409, 409]);
  });

  it("frees the entry when its line is removed or the draft is deleted", async () => {
    const { clientId, projectId } = await seed();
    const task = await seedTask(projectId);
    const { data: inv } = await draft(clientId, [taskLine(task.id)]);
    await api.send(inv.id);
    await api.patchInvoice(inv.id, { status: "draft" });
    await api.patchInvoice(inv.id, { lineItems: [] });
    const freed = (await api.getTask(task.id)).data;
    expect([freed.isBilled, freed.invoiceId ?? null]).toEqual([false, null]);
    const { data: next } = await draft(clientId, [taskLine(task.id)]);
    expect((await api.deleteInvoice(next.id)).status).toBe(204);
    expect((await draft(clientId, [taskLine(task.id)])).status).toBe(201);
  });

  it("checks again at send time, in the dry run too", async () => {
    const { clientId, projectId } = await seed();
    const task = await seedTask(projectId);
    const { getServerProvider } = await import("@/server/provider");
    // Two drafts for one entry can only exist in data written before this rule.
    const legacy = (n: string) => getServerProvider().createInvoice({
      clientId, invoiceNumber: n, issueDate: T0, dueDate: T0, status: "draft", subtotal: 100, total: 100,
      lineItems: [{ id: `li_${n}`, amount: 100, ...taskLine(task.id) } as never],
    });
    const a = await legacy("L-1"); const b = await legacy("L-2");
    expect((await api.send(a.id)).status).toBe(409);
    await api.deleteInvoice(b.id);
    expect((await api.send(a.id)).status).toBe(200);
    const c = await legacy("L-3");
    expect((await api.send(c.id, "?dry_run=true")).status).toBe(409);
    expect((await api.send(c.id)).status).toBe(409);
    expect((await api.getTask(task.id)).data.invoiceId).toBe(a.id);
  });
});

describe("billed entries (M4)", () => {
  it("locks time and money on an entry once its invoice is sent, but not its notes", async () => {
    const { clientId, projectId } = await seed();
    const task = await seedTask(projectId);
    const { data: inv } = await draft(clientId, [taskLine(task.id)]);
    expect((await api.patchTask(task.id, { endAt: T0 + 2 * HOUR })).status).toBe(200);
    await api.send(inv.id);
    for (const patch of [{ endAt: T0 + 3 * HOUR }, { durationMinutes: 5 }, { startAt: T0 - HOUR }, { projectId: (await seed()).projectId }]) {
      const r = await api.patchTask(task.id, patch);
      expect(r.status, JSON.stringify(patch)).toBe(409);
      expect(r.error?.message).toBe(`This time entry is on invoice ${inv.invoiceNumber} (sent), so its time and project are locked. To correct it, revise the invoice, change this time entry, then edit its line on the invoice too, because the line does not follow the time entry. ${REVISE_STEP}`);
    }
    // The web form resends every field; unchanged values are not an edit.
    const same = (await api.getTask(task.id)).data;
    expect((await api.patchTask(task.id, { startAt: same.startAt, endAt: same.endAt, projectId, isBilled: true, notes: "ok" })).data)
      .toMatchObject({ notes: "ok", isBilled: true, durationMinutes: 120 });
  });

  it("locks the amount of a billed expense", async () => {
    const { clientId } = await seed();
    const { data: exp } = await api.createExpense({ clientId, date: T0, amount: 40, category: "Travel" });
    const { data: inv } = await draft(clientId, [{ description: "Travel", quantity: 1, rate: 40, sourceType: "expense", sourceId: exp.id }]);
    await api.send(inv.id);
    expect((await api.patchExpense(exp.id, { amount: 1 })).status).toBe(409);
    expect((await api.patchExpense(exp.id, { isBilled: false })).status).toBe(409);
    expect((await api.patchExpense(exp.id, { note: "taxi" })).status).toBe(200);
    expect((await api.getExpense(exp.id)).data).toMatchObject({ amount: 40, isBilled: true, invoiceId: inv.id });
  });

  it("changes billed flags only through invoice actions", async () => {
    const { clientId, projectId } = await seed();
    const task = await seedTask(projectId);
    const refused = await api.patchTask(task.id, { isBilled: true });
    expect(refused.status).toBe(409);
    expect(refused.error?.message).toBe("Billed status changes only through an invoice. Add this time entry to an invoice and send it instead.");
    expect((await api.patchTask(task.id, { invoiceId: "inv_other" })).status).toBe(409);
    const create = { projectId, name: "n", startAt: T0, endAt: T0 + HOUR };
    expect((await api.createTask({ ...create, isBilled: true })).status).toBe(409);
    expect((await api.createTask({ ...create, isBilled: false })).status).toBe(201);
    expect((await api.createExpense({ clientId, date: T0, amount: 1, category: "x", isBilled: true })).status).toBe(409);
    const { data: inv } = await draft(clientId, [taskLine(task.id)]);
    await api.send(inv.id);
    expect((await api.patchTask(task.id, { isBilled: false })).status).toBe(409);
    expect((await api.getTask(task.id)).data).toMatchObject({ isBilled: true, invoiceId: inv.id });
  });

  it("lets an entry that no invoice holds be unmarked, so old hand-marked work is not stuck", async () => {
    const { projectId } = await seed();
    const { getServerProvider } = await import("@/server/provider");
    const task = await getServerProvider().createTask({ projectId, name: "old", startAt: T0, endAt: T0 + HOUR, isBilled: true, invoiceId: "inv_gone" });
    const r = await api.patchTask(task.id, { isBilled: false });
    expect(r.status).toBe(200);
    expect([r.data.isBilled, r.data.invoiceId ?? null]).toEqual([false, null]);
  });

  it("refuses to delete an entry that any invoice lists", async () => {
    const { clientId, projectId } = await seed();
    const task = await seedTask(projectId);
    await draft(clientId, [taskLine(task.id)]);
    expect((await api.deleteTask(task.id)).status).toBe(409);
  });
});

describe("invoice numbers (M12)", () => {
  it("refuses a number that is already used, on create and on edit", async () => {
    const { clientId } = await seed();
    const { data: a } = await draft(clientId, [], { invoiceNumber: "A-1" });
    const dup = await draft(clientId, [], { invoiceNumber: " A-1 " });
    expect(dup.status).toBe(409);
    expect(dup.error?.message).toBe("Invoice number A-1 is already used. Choose a different number.");
    const { data: b } = await draft(clientId, [], { invoiceNumber: "B-1" });
    expect((await api.patchInvoice(b.id, { invoiceNumber: "A-1" })).status).toBe(409);
    expect((await api.patchInvoice(a.id, { invoiceNumber: "A-1", notes: "same number" })).status).toBe(200);
  });

  it("skips numbers already taken when it assigns the next one", async () => {
    const { clientId } = await seed();
    const { data: first } = await draft(clientId, []);
    const n = Number(/(\d+)$/.exec(first.invoiceNumber)![1]);
    const taken = first.invoiceNumber.replace(/\d+$/, String(n + 1));
    await draft(clientId, [], { invoiceNumber: taken });
    expect((await draft(clientId, [])).data.invoiceNumber).toBe(first.invoiceNumber.replace(/\d+$/, String(n + 2)));
  });
});

describe("recurring sweep", () => {
  it("does not put work that a manual draft already lists on a second invoice", async () => {
    const { clientId, projectId } = await seed();
    const held = await seedTask(projectId); const free = await seedTask(projectId);
    await draft(clientId, [taskLine(held.id)]);
    const { data: s } = await api.createSchedule({ clientId, name: "Sweep", mode: "unbilled", frequency: "monthly", interval: 1, startDate: T0 });
    const { data: run } = await api.runSchedule(s.id);
    const lines = (await api.getInvoice(run.invoiceId!)).data.lineItems;
    expect(lines.map((l) => l.sourceId)).toEqual([free.id]);
  });
});
