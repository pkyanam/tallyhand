/**
 * P02 item 5 — weeks and days that contain a clock change. Each zone is set on
 * the process, and checked, so this holds whatever TZ the suite runs under.
 */
import { afterAll, describe, expect, it } from "vitest";
import { expensesInWeekRange, startOfWeekMonday, tasksInWeekRange, weeklyReckoningSummary } from "./aggregations";
import { addLocalDays } from "./datetime";
import { computeDueDate } from "./invoice";
import { tasksForDay, weekDays } from "./timesheet";
import type { Expense, Task } from "./entities";

const original = process.env.TZ;
afterAll(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });

const HOUR = 3_600_000;
const task = (id: string, startAt: number): Task =>
  ({ id, projectId: "p", name: id, startAt, endAt: startAt + HOUR / 2, durationMinutes: 30, tags: [], isBilled: false, createdAt: 0, updatedAt: 0 });
const expense = (id: string, date: number): Expense => ({ id, date, amount: 1, category: "x", isBilled: false, createdAt: 0, updatedAt: 0 });
const local = (ms: number) => { const d = new Date(ms); return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]; };

// [zone, Monday of the week, hours in that week]
const WEEKS: [string, [number, number, number], number][] = [
  ["America/New_York", [2026, 3, 2], 167], ["America/New_York", [2026, 10, 26], 169],
  ["Europe/Berlin", [2026, 3, 23], 167], ["Europe/Berlin", [2026, 10, 19], 169],
  ["Asia/Kolkata", [2026, 3, 2], 168], ["Asia/Kolkata", [2026, 10, 26], 168],
];

describe.each(WEEKS)("%s, week of %j", (zone, [year, month, day], hours) => {
  const inZone = (check: () => void) => () => {
    process.env.TZ = zone;
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone.replace("Calcutta", "Kolkata")).toBe(zone);
    check();
  };
  const at = (dayOffset: number, h: number, m = 0) => new Date(year, month - 1, day + dayOffset, h, m).getTime();

  it("really has the expected length", inZone(() => {
    expect((at(7, 0) - at(0, 0)) / HOUR).toBe(hours);
  }));

  it("starts every day at local midnight", inZone(() => {
    expect(weekDays(at(0, 0)).map(local)).toEqual(Array.from({ length: 7 }, (_, i) => local(at(i, 0))));
  }));

  it("puts every half hour of the week in exactly one day, the right one", inZone(() => {
    const tasks: Task[] = [];
    for (let t = at(0, 0); t < at(7, 0); t += HOUR / 2) {
      // Exactly 00:00 UTC means "this date" (see calendarMoment), so it is not a half hour of this zone.
      if (t % (24 * HOUR) !== 0) tasks.push(task(String(t), t));
    }
    const placed = weekDays(at(0, 0)).flatMap((start) => {
      const inDay = tasksForDay(tasks, start);
      for (const t of inDay) expect(new Date(t.startAt).getDate()).toBe(new Date(start).getDate());
      return inDay.map((t) => t.id);
    });
    expect(placed).toEqual(tasks.map((t) => t.id));
  }));

  it("keeps late Sunday in the week and Monday out of it", inZone(() => {
    const start = startOfWeekMonday(new Date(at(6, 23, 30)));
    expect(start).toBe(at(0, 0));
    const moments = [at(0, 0) - 1, at(0, 0), at(6, 23, 30), at(7, 0)];
    expect(tasksInWeekRange(moments.map((m, i) => task(`t${i}`, m)), start).map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(expensesInWeekRange(moments.map((m, i) => expense(`e${i}`, m)), start).map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(weeklyReckoningSummary(new Date(at(3, 12)), [], [], [], []).weekEndMs).toBe(at(7, 0));
  }));

  it("steps to the next and previous week on a Monday midnight", inZone(() => {
    expect([addLocalDays(at(0, 0), 7), addLocalDays(at(7, 0), -7)]).toEqual([at(7, 0), at(0, 0)]);
  }));

  it("sets a due date on the right calendar day", inZone(() => {
    expect(local(computeDueDate(at(0, 0, 30), 14))).toEqual(local(at(14, 0, 30)));
  }));
});
