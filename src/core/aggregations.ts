import type { Client, Expense, Invoice, Project, Task } from "@/core/entities";
import { heldEntries, isRunning } from "@/core/billable-work";
import { addLocalDays, calendarMoment } from "@/core/datetime";
import { priceTask, sumMoney } from "@/core/pricing";
import type { RateCard } from "@/core/rate-cards";

/** Monday 00:00 local for the week containing `date`. */
export function startOfWeekMonday(date: Date): number {
  const d = new Date(date);
  const day = d.getDay();
  const diff = (day + 6) % 7;
  d.setDate(d.getDate() - diff);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function weekTotalMinutes(
  tasks: Task[],
  weekStartMs: number,
): number {
  let mins = 0;
  for (const t of tasks) {
    if (calendarMoment(t.startAt, t.createdAt) >= weekStartMs) mins += t.durationMinutes;
  }
  return mins;
}

export type UnbilledClientRow = {
  clientId: string;
  clientName: string;
  amount: number;
};

/**
 * Sums unbilled task value by client, priced exactly as a new draft would be.
 * Running timers, and work already on an invoice (drafts included), are left out.
 */
export function unbilledByClient(
  tasks: Task[],
  projects: Project[],
  clients: Client[],
  rateCards: RateCard[] = [],
  invoices: Invoice[] = [],
): UnbilledClientRow[] {
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const clientById = new Map(clients.map((c) => [c.id, c]));
  const held = heldEntries(invoices);
  const totals = new Map<string, { name: string; amount: number }>();

  for (const t of tasks) {
    if (t.isBilled || isRunning(t) || held.has(`task:${t.id}`)) continue;
    const p = projectById.get(t.projectId);
    if (!p) continue;
    const c = clientById.get(p.clientId);
    const name = c?.name ?? "Unknown client";
    const { amount } = priceTask(t, p, c, rateCards);
    const prev = totals.get(p.clientId);
    if (prev) prev.amount = sumMoney([prev.amount, amount]);
    else totals.set(p.clientId, { name, amount });
  }

  return Array.from(totals.entries())
    .map(([clientId, v]) => ({
      clientId,
      clientName: v.name,
      amount: v.amount,
    }))
    .sort((a, b) => b.amount - a.amount);
}

export function recentEntries(tasks: Task[], limit = 10): Task[] {
  // Single-pass top-k (insertion into a ≤limit sorted window) instead of a
  // full O(n log n) sort + O(n) copy: O(n·limit) time, O(limit) memory.
  const top: Task[] = [];
  for (const t of tasks) {
    if (top.length < limit) {
      top.push(t);
      if (top.length === limit) top.sort((a, b) => b.startAt - a.startAt);
    } else if (t.startAt > top[top.length - 1].startAt) {
      top[top.length - 1] = t;
      top.sort((a, b) => b.startAt - a.startAt);
    }
  }
  if (top.length < limit) top.sort((a, b) => b.startAt - a.startAt);
  return top;
}

export function tasksInWeekRange(
  tasks: Task[],
  weekStartMs: number,
): Task[] {
  const weekEndMs = addLocalDays(weekStartMs, 7);
  return tasks.filter(
    (t) => calendarMoment(t.startAt, t.createdAt) >= weekStartMs && calendarMoment(t.startAt, t.createdAt) < weekEndMs,
  );
}

export function expensesInWeekRange(
  expenses: Expense[],
  weekStartMs: number,
): Expense[] {
  const weekEndMs = addLocalDays(weekStartMs, 7);
  return expenses.filter(
    (e) => calendarMoment(e.date, e.createdAt) >= weekStartMs && calendarMoment(e.date, e.createdAt) < weekEndMs,
  );
}

/** Overlap of [rangeStart, rangeEnd] with [winStart, winEnd] in minutes. */
export function minutesOverlapWorkWindow(
  rangeStart: number,
  rangeEnd: number,
  winStart: number,
  winEnd: number,
): number {
  const lo = Math.max(rangeStart, winStart);
  const hi = Math.min(rangeEnd, winEnd);
  if (hi <= lo) return 0;
  return Math.round((hi - lo) / 60000);
}

export type WeekdayGap = {
  dayStartMs: number;
  label: string;
  minutesInWindow: number;
  isGap: boolean;
};

/**
 * For Mon–Fri of the week containing `now`, sums tracked minutes overlapping
 * each day’s 09:00–17:00 local window. Flags gaps when total is under 2 hours.
 */
export function detectGaps(now: Date, tasks: Task[]): WeekdayGap[] {
  const weekStart = startOfWeekMonday(now);
  const out: WeekdayGap[] = [];
  for (let d = 0; d < 5; d++) {
    const day = new Date(weekStart);
    day.setDate(day.getDate() + d);
    const y = day.getFullYear();
    const m = day.getMonth();
    const date = day.getDate();
    const winStart = new Date(y, m, date, 9, 0, 0, 0).getTime();
    const winEnd = new Date(y, m, date, 17, 0, 0, 0).getTime();
    const dayStartMs = new Date(y, m, date, 0, 0, 0, 0).getTime();
    let minutesInWindow = 0;
    for (const t of tasks) {
      minutesInWindow += minutesOverlapWorkWindow(
        t.startAt,
        t.endAt,
        winStart,
        winEnd,
      );
    }
    const label = day.toLocaleDateString(undefined, {
      weekday: "long",
      month: "short",
      day: "numeric",
    });
    out.push({
      dayStartMs,
      label,
      minutesInWindow,
      isGap: minutesInWindow < 120,
    });
  }
  return out;
}

export type WeeklyReckoningSummary = {
  weekStartMs: number;
  weekEndMs: number;
  trackedWeekMinutes: number;
  unbilledTaskAmountByClient: UnbilledClientRow[];
  weekExpenseTotal: number;
  weekUnbilledExpenseTotal: number;
};

export function weeklyReckoningSummary(
  now: Date,
  tasks: Task[],
  expenses: Expense[],
  projects: Project[],
  clients: Client[],
  rateCards: RateCard[] = [],
  invoices: Invoice[] = [],
): WeeklyReckoningSummary {
  const weekStartMs = startOfWeekMonday(now);
  const weekEndMs = addLocalDays(weekStartMs, 7);
  const inWeekTasks = tasksInWeekRange(tasks, weekStartMs);
  const trackedWeekMinutes = inWeekTasks.reduce(
    (a, t) => a + t.durationMinutes,
    0,
  );
  const weekExps = expensesInWeekRange(expenses, weekStartMs);
  const weekExpenseTotal = weekExps.reduce((a, e) => a + e.amount, 0);
  const weekUnbilledExpenseTotal = weekExps
    .filter((e) => !e.isBilled)
    .reduce((a, e) => a + e.amount, 0);
  const unbilledTaskAmountByClient = unbilledByClient(
    tasks,
    projects,
    clients,
    rateCards,
    invoices,
  );
  return {
    weekStartMs,
    weekEndMs,
    trackedWeekMinutes,
    unbilledTaskAmountByClient,
    weekExpenseTotal,
    weekUnbilledExpenseTotal,
  };
}

export function unbilledTaskIdsForClient(
  clientId: string,
  tasks: Task[],
  projects: Project[],
  invoices: Invoice[] = [],
): string[] {
  const held = heldEntries(invoices);
  const projectIds = new Set(
    projects.filter((p) => p.clientId === clientId).map((p) => p.id),
  );
  return tasks
    .filter((t) => !t.isBilled && !isRunning(t) && !held.has(`task:${t.id}`) && projectIds.has(t.projectId))
    .map((t) => t.id);
}

export function unbilledExpenseIdsForClient(
  clientId: string,
  expenses: Expense[],
  projects: Project[],
  invoices: Invoice[] = [],
): string[] {
  const held = heldEntries(invoices);
  const projectIds = new Set(
    projects.filter((p) => p.clientId === clientId).map((p) => p.id),
  );
  return expenses
    .filter((e) => {
      if (e.isBilled || held.has(`expense:${e.id}`)) return false;
      if (e.clientId === clientId) return true;
      if (e.projectId && projectIds.has(e.projectId)) return true;
      return false;
    })
    .map((e) => e.id);
}
