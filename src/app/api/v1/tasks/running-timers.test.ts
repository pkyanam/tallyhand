/** Field report F4 — a running timer must not read as a finished zero-hour entry. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest, readJson, setupApiEnv, teardownApiEnv } from "../_tests/helpers";
import { api, seed, seedTask, T0, HOUR } from "../_tests/billing-fixture";
import { GET } from "./route";

let db: string;
beforeEach(() => { db = setupApiEnv(); vi.useFakeTimers({ toFake: ["Date"], now: T0 + 14 * HOUR }); });
afterEach(() => { vi.useRealTimers(); teardownApiEnv(db); });
type Row = { id: string; durationMinutes: number; endAt: number; isRunning?: boolean; elapsedMinutes?: number };
const list = async (headers?: Record<string, string>) =>
  ((await readJson(await GET(makeRequest("/api/v1/tasks", { headers })))).body as { data: Row[] }).data;

describe("running timers in the API (F4)", () => {
  it("are marked as running, with the time elapsed, in the list and on their own", async () => {
    const { projectId } = await seed();
    const { data: timer } = await api.createTask({ projectId, name: "Overnight", startAt: T0, endAt: 0 });
    const done = await seedTask(projectId, 60);
    const rows = await list();
    expect(rows.find((t) => t.id === timer.id)).toMatchObject({ isRunning: true, elapsedMinutes: 840, endAt: 0, durationMinutes: 0 });
    const finished = rows.find((t) => t.id === done.id)!;
    expect("isRunning" in finished || "elapsedMinutes" in finished).toBe(false);
    expect((await api.getTask(timer.id)).data).toMatchObject({ isRunning: true, elapsedMinutes: 840 });
  });

  it("drop the marker once stopped", async () => {
    const { projectId } = await seed();
    const { data: timer } = await api.createTask({ projectId, name: "Overnight", startAt: T0, endAt: 0 });
    await api.patchTask(timer.id, { endAt: T0 + 2 * HOUR });
    expect((await api.getTask(timer.id)).data).toMatchObject({ durationMinutes: 120 });
    expect((await api.getTask(timer.id)).data).not.toHaveProperty("isRunning");
  });

  it("stay in their stored shape for the web app, whose export must restore cleanly", async () => {
    const { projectId } = await seed();
    await api.createTask({ projectId, name: "Overnight", startAt: T0, endAt: 0 });
    expect((await list({ "x-tallyhand-sync": "1" }))[0]).not.toHaveProperty("isRunning");
  });
});
