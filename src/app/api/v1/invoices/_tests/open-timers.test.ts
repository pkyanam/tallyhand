/** P02 item 2 — a running timer is never billed (M1). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupApiEnv, teardownApiEnv } from "../../_tests/helpers";
import { api, draft, HOUR, seed, seedTask, T0, taskLine } from "../../_tests/billing-fixture";
import { previewScheduleRun } from "../../_lib/schedule-preview";
import { getServerProvider } from "@/server/provider";
import { retainerUsage, type Retainer } from "@/core/recurring";
import { unbilledByClient, unbilledTaskIdsForClient } from "@/core/aggregations";
import type { Task } from "@/core/entities";

let db: string;
beforeEach(() => { db = setupApiEnv(); });
afterEach(() => teardownApiEnv(db));
const RUNNING = "This time entry is still running. Stop the timer before billing it.";
const sweep = (clientId: string) =>
  api.createSchedule({ clientId, name: "Sweep", mode: "unbilled", frequency: "monthly", interval: 1, startDate: T0 });

describe("open timers (M1)", () => {
  it("is not swept by a recurring run, and stays billable after it stops", async () => {
    const { clientId, projectId } = await seed();
    const { data: timer } = await api.createTask({ projectId, name: "Live", startAt: T0, endAt: 0 });
    const { data: schedule } = await sweep(clientId);
    const stored = (await getServerProvider().getRecurringSchedule(schedule.id))!;
    expect((await previewScheduleRun(getServerProvider(), stored)).wouldCreateInvoice).toBe(false);
    expect((await api.runSchedule(schedule.id)).data).toMatchObject({ invoiceId: null, skipped: "empty" });
    const stopped = await api.patchTask(timer.id, { endAt: T0 + 4 * HOUR });
    expect(stopped.data).toMatchObject({ durationMinutes: 240, isBilled: false });
    const { data: run } = await api.runSchedule(schedule.id);
    expect((await api.getInvoice(run.invoiceId!)).data.total).toBe(400);
  });

  it("cannot be put on a draft, added to one, or sent", async () => {
    const { clientId, projectId } = await seed();
    const { data: timer } = await api.createTask({ projectId, name: "Live", startAt: T0, endAt: 0 });
    const create = await draft(clientId, [taskLine(timer.id)]);
    expect(create.status).toBe(409);
    expect(create.error?.message).toBe(RUNNING);
    const { data: inv } = await draft(clientId, []);
    expect((await api.patchInvoice(inv.id, { lineItems: [taskLine(timer.id)] })).error?.message).toBe(RUNNING);

    const done = await seedTask(projectId);
    const { data: other } = await draft(clientId, [taskLine(done.id)]);
    await api.patchTask(done.id, { endAt: 0 }); // restarted while on a draft
    expect((await api.send(other.id, "?dry_run=true")).error?.message).toBe(RUNNING);
    expect((await api.send(other.id)).error?.message).toBe(RUNNING);
    expect((await api.getTask(done.id)).data.isBilled).toBe(false);
  });

  it("can always be stopped, even if an old sweep already marked it billed", async () => {
    const { clientId, projectId } = await seed();
    const p = getServerProvider();
    const timer = await p.createTask({ projectId, name: "Live", startAt: T0, endAt: 0 });
    const inv = await p.createInvoice({ clientId, invoiceNumber: "OLD-1", issueDate: T0, dueDate: T0, status: "sent", subtotal: 0, total: 0,
      lineItems: [{ id: "li_1", amount: 0, ...taskLine(timer.id, 0) } as never] });
    await p.updateTask(timer.id, { isBilled: true, invoiceId: inv.id });
    expect((await api.patchTask(timer.id, { endAt: T0 + 4 * HOUR })).data.durationMinutes).toBe(240);
  });

  it("is left out of the unbilled lists and retainer use", async () => {
    const { clientId, projectId } = await seed();
    const at = { projectId, name: "n", tags: [], isBilled: false, createdAt: 0, updatedAt: 0, startAt: T0 };
    const tasks: Task[] = [{ ...at, id: "done", endAt: T0 + HOUR, durationMinutes: 60 }, { ...at, id: "live", endAt: 0, durationMinutes: 30 }];
    const project = { id: projectId, clientId, name: "p", archived: false, createdAt: 0, updatedAt: 0 };
    const client = { id: clientId, name: "c", defaultRate: 100, archived: false, createdAt: 0, updatedAt: 0 };
    expect(unbilledTaskIdsForClient(clientId, tasks, [project])).toEqual(["done"]);
    expect(unbilledByClient(tasks, [project], [client])[0].amount).toBe(100);
    const retainer = { clientId, startDate: 0, totalHours: 10 } as Retainer;
    expect(retainerUsage(retainer, tasks, new Map([[projectId, project]])).usedMinutes).toBe(60);
  });
});
