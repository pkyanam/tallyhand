import { describe, expect, it } from "vitest";
import {
  daysBetween,
  DEFAULT_DUNNING_CONFIG,
  firstLateFeeAt,
  firstOverdueRun,
  isOverdue,
  lateFeesOn,
  overduePatch,
  planOverdue,
  planReminders,
  renderReminder,
  MS_PER_DAY,
  type DunningConfig,
  type LateFeePolicy,
  type OverdueContext,
} from "./dunning";
import { DEFAULT_SETTINGS, type Invoice } from "./entities";

const DAY = MS_PER_DAY;
const NOW = Date.UTC(2026, 8, 26, 12, 0, 0); // Sep 26 2026

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  const issueDate = NOW - 60 * DAY;
  return {
    id: "inv_1",
    clientId: "cli_1",
    invoiceNumber: "INV-1001",
    issueDate,
    dueDate: issueDate + 30 * DAY, // due 30 days ago
    status: "sent",
    lineItems: [],
    subtotal: 1000,
    total: 1000,
    createdAt: issueDate,
    updatedAt: issueDate,
    ...overrides,
  };
}

function config(overrides: Partial<DunningConfig> = {}): DunningConfig {
  return {
    ...DEFAULT_DUNNING_CONFIG,
    lateFee: { ...DEFAULT_DUNNING_CONFIG.lateFee, ...overrides.lateFee },
    ...overrides,
  };
}

const plan = (inv: Invoice, c: DunningConfig, ctx: Partial<OverdueContext> = {}) =>
  planOverdue(inv, c, { now: NOW, firstRunAt: 0, payment: "none", currency: "USD", ...ctx });
const written = (inv: Invoice, c: DunningConfig) =>
  planReminders(inv, plan(inv, c), { ...DEFAULT_SETTINGS, dunning: c }, "Acme Corp", NOW);

describe("daysBetween / isOverdue", () => {
  it("floors to whole days and never goes negative", () => {
    expect(daysBetween(NOW, NOW + 12 * 3_600_000)).toBe(0);
    expect(daysBetween(NOW - 36 * 3_600_000, NOW)).toBe(1);
    expect(daysBetween(NOW, NOW - DAY)).toBe(0);
  });

  it("only flags sent invoices past their due date", () => {
    expect(isOverdue(invoice(), NOW)).toBe(true);
    expect(isOverdue(invoice({ status: "draft" }), NOW)).toBe(false);
    expect(
      isOverdue(invoice({ status: "sent", dueDate: NOW + DAY }), NOW),
    ).toBe(false);
    expect(isOverdue(invoice({ status: "paid" }), NOW)).toBe(false);
  });
});

describe("planOverdue reminders", () => {
  it("is due for every crossed schedule day without history", () => {
    // 30 days overdue, schedule [7, 14, 30] → all three stages.
    const c = config();
    expect(plan(invoice(), c)).toMatchObject({ reminderDays: [7, 14, 30], newlyOverdue: true });
    expect(written(invoice(), c).map((r) => r.stage)).toEqual([0, 1, 2]);
  });

  it("skips schedule days already recorded in reminderLog", () => {
    const inv = invoice({ reminderLog: [{ reminderDay: 7, sentAt: NOW - 20 * DAY }] });
    // Reminder history exists → not "newly" overdue.
    expect(plan(inv, config())).toMatchObject({ reminderDays: [14, 30], newlyOverdue: false });
  });

  it("ignores non-overdue and disabled configs", () => {
    expect(plan(invoice({ dueDate: NOW + DAY }), config())).toMatchObject({ reminderDays: [], skipped: [{ reason: "not_overdue" }] });
    expect(plan(invoice(), config({ enabled: false }))).toMatchObject({ reminderDays: [], skipped: [{ reason: "reminders_off" }] });
  });

  it("escalates tone across stages when enabled", () => {
    const subjects = written(invoice(), config()).map((r) => r.subject);
    expect(subjects[0]).toContain("Friendly reminder");
    expect(subjects[2]).toContain("Final notice");
  });

  it("uses the friendly tone for every stage when escalation is off", () => {
    for (const r of written(invoice(), config({ escalatingTone: false }))) expect(r.subject).toContain("Friendly reminder");
  });

  it("asks for the amount in the invoice's currency", () => {
    expect(written(invoice({ currency: "EUR" }), config())[0].body).toContain("\u20ac1000.00");
    expect(written(invoice({ currency: "JPY" }), config())[0].body).toContain("JPY 1000 ");
  });

  it("reads the first run from any invoice's history", () => {
    expect(firstOverdueRun([invoice()])).toBeUndefined();
    expect(firstOverdueRun([invoice({ status: "paid", overdueNotifiedAt: 50 }), invoice({ reminderLog: [{ reminderDay: 7, sentAt: 40 }] })])).toBe(40);
  });
});

describe("renderReminder", () => {
  it("clamps the stage to the last tone template", () => {
    const { subject } = renderReminder({
      clientName: "Acme",
      invoiceNumber: "INV-1",
      amountDue: 100,
      daysOverdue: 90,
      stage: 99,
      escalatingTone: true,
    });
    expect(subject).toContain("Final notice");
  });
});

describe("late fees", () => {
  const fees = (overrides: Partial<LateFeePolicy> = {}) => config({ lateFee:
    { enabled: true, type: "percent", amount: 1.5, graceDays: 30, recurring: "once", appliesFrom: 0, currency: "USD", ...overrides } });
  const overdue = (days: number, extra: Partial<Invoice> = {}) => invoice({ dueDate: NOW - days * DAY, updatedAt: NOW - 400 * DAY, createdAt: NOW - 400 * DAY, ...extra });
  const fee = (inv: Invoice, c: DunningConfig) => plan(inv, c).lateFee?.amount ?? 0;

  it("falls due once the due day and the grace days are over", () => {
    const local = Date.UTC(2026, 8, 1, 5); // midnight in New York
    expect(firstLateFeeAt(local, 0)).toBe(local + DAY);
    expect(firstLateFeeAt(local, 30)).toBe(local + 31 * DAY);
    // A date without a time zone: that day ends last twelve hours after midnight UTC.
    expect(firstLateFeeAt(Date.UTC(2026, 8, 1), 0)).toBe(Date.UTC(2026, 8, 2, 12));
    expect([fee(overdue(30), fees()), fee(overdue(31), fees())]).toEqual([0, 15]);
  });

  it("charges a percentage or a flat amount", () => {
    expect(fee(overdue(31), fees())).toBe(15);
    expect(fee(overdue(31), fees({ type: "flat", amount: 25 }))).toBe(25);
  });

  it("takes a percentage of the invoice without the late fees already on it", () => {
    const inv = overdue(75, { total: 1015, subtotal: 1015, lateFeeApplications: [{ appliedAt: NOW - 40 * DAY, amount: 15 }],
      lineItems: [{ id: "a", description: "Late fee (1.5%, 31 days overdue)", quantity: 1, rate: 15, amount: 15, sourceType: "manual" }] });
    expect(fee(inv, fees({ recurring: "monthly" }))).toBe(15);
  });

  it("subtracts each charged fee once, and never a line from tracked work", () => {
    const line = (id: string, amount: number, extra: object = {}) => ({ id, description: "Work", quantity: 1, rate: amount, amount, sourceType: "manual" as const, ...extra });
    const charged = { total: 120, subtotal: 120, lateFeeApplications: [{ appliedAt: NOW - 40 * DAY, amount: 10 }] };
    // The labelled line accounts for the recorded fee, so another line of the same amount is work.
    const labelled = overdue(75, { ...charged, lineItems: [line("a", 100), line("b", 10), line("f", 10, { description: "Late fee (10%, 31 days overdue)" })] });
    // The fee was deleted; an hour that happens to cost the same is still work.
    const tracked = overdue(75, { ...charged, lineItems: [line("a", 110), line("t", 10, { sourceType: "task", sourceId: "t1" })] });
    const c = fees({ amount: 10, recurring: "monthly" });
    expect([fee(labelled, c), fee(tracked, c)]).toEqual([11, 12]);
  });

  it("counts as on only with both fields the server sets", () => {
    const on = fees().lateFee;
    expect([on, { ...on, currency: undefined }, { ...on, appliesFrom: undefined }, { ...on, enabled: false }].map(lateFeesOn)).toEqual([true, false, false, false]);
  });

  it("does not claim that what is left is a late fee when it only has the same amount", () => {
    // The customer deleted the $25 fee from an invoice for $25 of work.
    const inv = overdue(75, { total: 25, subtotal: 25, lateFeeApplications: [{ appliedAt: NOW - 40 * DAY, amount: 25 }],
      lineItems: [{ id: "a", description: "Work", quantity: 1, rate: 25, amount: 25, sourceType: "manual" }] });
    const skip = plan(inv, fees({ type: "flat", amount: 25, recurring: "monthly" })).skipped.at(-1);
    expect(skip).toMatchObject({ reason: "nothing_owed", message: expect.stringContaining("match late fees charged before") });
  });

  it("tells how to give an invoice a currency, and what that does to this fee", () => {
    const skip = planOverdue(overdue(35), fees({ type: "flat", amount: 25, currency: "EUR" }), { now: NOW, firstRunAt: 0, payment: "none", currency: "EUR" }).skipped.at(-1);
    expect(skip).toMatchObject({ reason: "other_currency", message: expect.stringMatching(/Revise it, set its currency and send it again.*fall due after that/) });
  });

  it("charges once when recurring is 'once'", () => {
    expect(fee(overdue(35, { lateFeeApplications: [{ appliedAt: NOW - 2 * DAY, amount: 15 }] }), fees())).toBe(0);
  });

  it("charges once per 30 days when recurring is 'monthly', and never for a month that has passed", () => {
    const c = fees({ recurring: "monthly" });
    // 75 days overdue, grace 30 → periods start on days 31 and 61; the second has no fee yet.
    expect(fee(overdue(75, { lateFeeApplications: [{ appliedAt: NOW - 40 * DAY, amount: 15 }] }), c)).toBe(15);
    expect(fee(overdue(75, { lateFeeApplications: [{ appliedAt: NOW - 40 * DAY, amount: 15 }, { appliedAt: NOW - 10 * DAY, amount: 15 }] }), c)).toBe(0);
    const late = plan(overdue(135), c);
    expect(late.lateFee?.amount).toBe(15);
    expect(late.skipped).toEqual([expect.objectContaining({ reason: "month_missed", message: expect.stringContaining("3 earlier monthly fees were not charged") })]);
  });

  it("never charges more monthly fees than months overdue, also when the due date is moved later", () => {
    const inv = overdue(35, { lateFeeApplications: [{ appliedAt: NOW - 70 * DAY, amount: 15 }, { appliedAt: NOW - 40 * DAY, amount: 15 }] });
    expect(plan(inv, fees({ recurring: "monthly" }))).toMatchObject({ lateFee: null, skipped: [{ reason: "already_charged" }] });
  });

  it("respects the maxTotal cap", () => {
    const capped = { type: "flat" as const, amount: 25, maxTotal: 30 };
    expect(fee(overdue(65, { lateFeeApplications: [{ appliedAt: NOW - 20 * DAY, amount: 20 }] }), fees({ ...capped, recurring: "monthly" }))).toBe(10);
    expect(fee(overdue(31), fees(capped))).toBe(25);
    expect(fee(overdue(31), fees({ ...capped, maxTotal: 0 }))).toBe(0);
  });

  it("is disabled by default, and paused until the terms are confirmed", () => {
    expect(plan(overdue(31), config()).skipped).toEqual([]);
    expect(plan(overdue(31), fees({ appliesFrom: undefined }))).toMatchObject({ lateFee: null, skipped: [{ reason: "terms_not_confirmed" }] });
  });

  it("stores one line, the totals and the record, and leaves the invoice it was given alone", () => {
    const inv = overdue(31, { reminderLog: [{ reminderDay: 7, sentAt: 1 }, { reminderDay: 14, sentAt: 2 }, { reminderDay: 30, sentAt: 3 }] });
    const patch = overduePatch(inv, plan(inv, fees()), NOW);
    expect(patch).toEqual({ subtotal: 1015, total: 1015, updatedAt: NOW, lateFeeApplications: [{ appliedAt: NOW, amount: 15 }],
      lineItems: [{ id: expect.any(String), description: "Late fee (1.5%, 31 days overdue)", quantity: 1, rate: 15, amount: 15, sourceType: "manual" }] });
    expect(inv.total).toBe(1000);
  });

  it("does not move updatedAt for a reminder, because payments use it as the revision", () => {
    const inv = overdue(8);
    expect(overduePatch(inv, plan(inv, config()), NOW)).toEqual({ overdueNotifiedAt: NOW, reminderLog: [{ reminderDay: 7, sentAt: NOW }] });
  });
});
