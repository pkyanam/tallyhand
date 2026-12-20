/**
 * Field report F2 (and F1, which causes it): the hosted agent stores a
 * date-only entry at 00:00 UTC, which is 7 PM the evening before in New York.
 * Dates are the ones reported. 2, 9, 23 and 30 November 2026 are Mondays.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expensesInWeekRange, startOfWeekMonday, tasksInWeekRange, weeklyReckoningSummary } from "./aggregations";
import { addLocalDays, calendarMoment, DATE_ONLY_AT_UTC_MIDNIGHT_UNTIL } from "./datetime";
import { taskToLineItem } from "./invoice";
import { cardStartOfDay, type RateCard } from "./rate-cards";
import { signShareToken } from "./share";
import { tasksForDay, weekDays } from "./timesheet";
import { resolveShareToken, type ShareDeps } from "@/lib/share/service";
import type { Client, Expense, Project, Task } from "./entities";

const original = process.env.TZ;
process.env.TZ = "America/New_York"; // before any date below is built
beforeAll(() => { expect(new Date(2026, 10, 9).toISOString()).toBe("2026-11-09T05:00:00.000Z"); });
afterAll(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });

const HOUR = 3_600_000;
const base = { projectId: "p", tags: [], isBilled: false, createdAt: 0, updatedAt: 0 };
const entry = (id: string, startAt: number, hours = 8): Task =>
  ({ ...base, id, name: id, startAt, endAt: startAt + hours * HOUR, durationMinutes: hours * 60 });
/** What log_time stores today from the hosted server: UTC midnight of the typed date. */
const dateOnly = (day: string) => entry(day, Date.parse(`${day}T00:00:00Z`));
/** What a correct entry looks like: 9 AM in New York. */
const nineAm = (month: number, day: number) => entry(`9am-${month}-${day}`, new Date(2026, month - 1, day, 9).getTime());
const iso = (month: number, day: number) => `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
const ids = (tasks: { id: string }[]) => tasks.map((t) => t.id).sort();

const november = Array.from({ length: 30 }, (_, i) => i + 1);
const all = november.flatMap((d) => [dateOnly(iso(11, d)), nineAm(11, d)]);
const both = (...days: number[]) => days.flatMap((d) => [iso(11, d), `9am-11-${d}`]).sort();

describe("weeks and days in New York", () => {
  it("puts the reported Mondays on their own sheet, not the one before", () => {
    const sheet = (day: number) => ids(tasksInWeekRange(all, new Date(2026, 10, day).getTime()));
    expect(sheet(2)).toEqual(both(2, 3, 4, 5, 6, 7, 8));
    expect(sheet(9)).toEqual(both(9, 10, 11, 12, 13, 14, 15));
    expect(sheet(23)).toEqual(both(23, 24, 25, 26, 27, 28, 29));
    expect(sheet(30)).toEqual(both(30));
  });

  it("does the same for weeks that start on Sunday", () => {
    const sunday = (day: number) => ids(tasksInWeekRange(all, new Date(2026, 10, day).getTime()));
    expect(sunday(1)).toEqual(both(1, 2, 3, 4, 5, 6, 7));
    expect(sunday(8)).toEqual(both(8, 9, 10, 11, 12, 13, 14));
  });

  it("works when the caller gives the week start as UTC midnight too", () => {
    expect(ids(tasksInWeekRange(all.filter((t) => t.id.startsWith("2026")), Date.UTC(2026, 10, 2))))
      .toEqual([2, 3, 4, 5, 6, 7, 8].map((d) => iso(11, d)));
  });

  it("shows each entry once, under its own day", () => {
    for (const start of [1, 2, 8, 9, 22, 23]) {
      weekDays(new Date(2026, 10, start).getTime()).forEach((day, i) => {
        if (start + i <= 30) expect(ids(tasksForDay(all, day))).toEqual(both(start + i));
      });
    }
  });

  it("holds in summer and across both clock changes", () => {
    for (const [month, day] of [[3, 2], [3, 9], [7, 6], [10, 26], [11, 2]]) {
      const start = startOfWeekMonday(new Date(2026, month - 1, day, 12));
      const days = Array.from({ length: 9 }, (_, i) => new Date(addLocalDays(start, i - 1)));
      const tasks = days.map((d) => dateOnly(iso(d.getMonth() + 1, d.getDate())));
      expect(ids(tasksInWeekRange(tasks, start))).toEqual(ids(tasks.slice(1, 8)));
    }
  });

  it("applies to expenses and the weekly review", () => {
    const expense = (day: string): Expense => ({ id: day, date: Date.parse(`${day}T00:00:00Z`), amount: 10, category: "x", isBilled: false, createdAt: 0, updatedAt: 0 });
    const expenses = [expense("2026-11-08"), expense("2026-11-09")];
    expect(ids(expensesInWeekRange(expenses, new Date(2026, 10, 9).getTime()))).toEqual(["2026-11-09"]);
    const review = weeklyReckoningSummary(new Date(2026, 10, 10, 12), [dateOnly("2026-11-08"), dateOnly("2026-11-09")], expenses, [], []);
    expect([review.trackedWeekMinutes, review.weekExpenseTotal]).toEqual([480, 10]);
  });

  it("charges a date-only entry the rate card that starts that day", () => {
    const project: Project = { id: "p", clientId: "c", name: "P", archived: false, createdAt: 0, updatedAt: 0 };
    const client: Client = { id: "c", name: "C", defaultRate: 100, archived: false, createdAt: 0, updatedAt: 0 };
    const card: RateCard = { id: "r", clientId: "c", name: "New", defaultRate: 150, lines: [], effectiveFrom: cardStartOfDay("2026-11-09"), archived: false, createdAt: 0, updatedAt: 0 };
    const rate = (task: Task) => taskToLineItem(task, project, client, [card]).rate;
    expect([dateOnly("2026-11-08"), dateOnly("2026-11-09"), nineAm(11, 9)].map(rate)).toEqual([100, 150, 150]);
  });
});

describe("the date-only rule", () => {
  const dateIn = (timeZone: string, ts: number) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(ts);

  it("keeps the typed date in every zone people bill from", () => {
    for (const zone of ["Pacific/Honolulu", "America/Los_Angeles", "America/New_York", "Europe/London", "Europe/Berlin", "Asia/Kolkata", "Asia/Tokyo", "Pacific/Auckland"])
      for (const day of ["2026-01-15", "2026-07-15", "2026-11-09"])
        expect(dateIn(zone, calendarMoment(Date.parse(`${day}T00:00:00Z`))), `${zone} ${day}`).toBe(day);
  });

  it("leaves every other moment alone", () => {
    const sevenPm = new Date(2026, 10, 8, 19).getTime();
    expect([sevenPm - 60_000, sevenPm + 1, sevenPm + 60_000].map((ts) => calendarMoment(ts) - ts)).toEqual([0, 0, 0]);
  });

  it("known limit: work really started at 7:00 PM sharp counts as the next day, until the cutoff is set", () => {
    const sevenPm = new Date(2026, 10, 8, 19).getTime(), release = Date.UTC(2027, 0, 1);
    expect(DATE_ONLY_AT_UTC_MIDNIGHT_UNTIL).toBe(Infinity);
    expect(dateIn("America/New_York", calendarMoment(sevenPm))).toBe("2026-11-09");
    expect(dateIn("America/New_York", calendarMoment(sevenPm, release - 1, release))).toBe("2026-11-09"); // old entry
    expect(dateIn("America/New_York", calendarMoment(sevenPm, release, release))).toBe("2026-11-08"); // stored correctly later
  });
});

/**
 * The sheet the owner reported is built in src/lib/share/service.ts, which P01 owns.
 * SKIPPED until that file uses the shared week range:
 *   const tasks = tasksInWeekRange(allTasks.filter((t) => projectIds.has(t.projectId) && !isRunning(t)), weekStart);
 */
describe.skip("the shared weekly timesheet (needs src/lib/share/service.ts)", () => {
  const secret = "test-share-secret-12345678901234567890";
  const sheet = async (weekStartMs: number, tasks: Task[]) => {
    const link = { id: "l", userId: "u", type: "timesheet", target: { clientId: "c", weekStartMs }, expiresAt: Date.now() + HOUR, createdAt: 0 };
    const provider = {
      getShareLinkById: async () => link, getClient: async () => ({ id: "c", name: "C", defaultRate: 100 }),
      listProjectsByClient: async () => [{ id: "p", clientId: "c" }], listTasks: async () => tasks, listTimesheetApprovalsByLink: async () => [],
    } as unknown as ShareDeps["ownerProvider"];
    const token = signShareToken({ v: 1, lid: "l", typ: "timesheet", exp: link.expiresAt }, secret);
    return (await resolveShareToken({ ownerProvider: provider, providerForUser: () => provider, shareSecret: secret, baseUrl: "" }, token)).timesheet!;
  };

  it("F2: shows 9 November on the 9 November sheet", async () => {
    expect(ids((await sheet(new Date(2026, 10, 2).getTime(), all)).tasks)).toEqual(both(2, 3, 4, 5, 6, 7, 8));
    expect(ids((await sheet(new Date(2026, 10, 9).getTime(), all)).tasks)).toEqual(both(9, 10, 11, 12, 13, 14, 15));
  });

  it("F4: leaves a running timer off the client's sheet", async () => {
    const running = { ...nineAm(11, 3), id: "running", endAt: 0, durationMinutes: 0 };
    expect((await sheet(new Date(2026, 10, 2).getTime(), [running])).tasks).toEqual([]);
  });
});
