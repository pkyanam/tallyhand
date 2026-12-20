/**
 * Overdue reminders and late fees: the rules, with no I/O.
 *
 * A run handles one invoice at a time. `planOverdue` says what is due right
 * now and what is skipped and why; `overduePatch` turns that into the change to
 * store. Storage does both inside one transaction with the invoice's payments
 * (`StorageProvider.settleOverdue`), so nothing can come between them.
 *
 * Whenever a fee or reminder might be wrong, it is skipped and the plan says so.
 */
import type { ID, Invoice, InvoiceLineItem, Settings } from "./entities";
import { newId } from "./id";

export const MS_PER_DAY = 86_400_000;

export interface LateFeePolicy {
  enabled: boolean;
  /**
   * "flat" = fixed amount per application, in `currency`;
   * "percent" = percent of the invoice total, not counting earlier late fees.
   */
  type: "flat" | "percent";
  /** Currency amount when "flat"; percentage points (e.g. 1.5 = 1.5%) when "percent". */
  amount: number;
  /** Full days after the due date before a fee falls due. */
  graceDays: number;
  /**
   * "once" charges a single fee, ever; "monthly" charges one when the grace
   * days are over and another every 30 days after that.
   */
  recurring: "once" | "monthly";
  /** Cap on cumulative late fees per invoice. Omit = no cap. */
  maxTotal?: number;
  /**
   * When these terms were turned on or last changed (ms epoch), set by the
   * server (see `mergeSettings`). Only fees that fall due later are charged.
   * Absent = saved before fees worked and never confirmed, so none are charged.
   */
  appliesFrom?: number;
  /**
   * What currency a flat `amount` and `maxTotal` are in, set by the server from
   * the workspace currency (see `mergeSettings`). Changing the workspace currency
   * later does not change it, so a number never turns into other money.
   */
  currency?: string;
}

/** Do these terms name an amount of money, rather than only a percentage? */
export const namesMoney = (policy: LateFeePolicy) => policy.type === "flat" || policy.maxTotal !== undefined;

/** No ordinary late fee is larger, so a higher rate is taken for a slip. A flat amount can still be any size. */
export const MAX_LATE_FEE_PERCENT = 50;

/** Turned on since fees began to work, so that a run may charge them. */
export const lateFeesOn = (policy: LateFeePolicy) =>
  policy.enabled && policy.appliesFrom !== undefined && policy.currency !== undefined;

/** Why some invoices get no fee after the workspace currency changed, or undefined. */
export const otherCurrencyNotice = (policy: LateFeePolicy, workspaceCurrency: string): string | undefined =>
  lateFeesOn(policy) && namesMoney(policy) && policy.currency !== workspaceCurrency
    ? `Your late-fee amounts are in ${policy.currency}, and your default currency is now ${workspaceCurrency}. Only invoices in ${policy.currency} are charged. To charge in ${workspaceCurrency}, turn late fees off, enter the amounts for ${workspaceCurrency} and turn them on again.`
    : undefined;

export interface DunningConfig {
  enabled: boolean;
  /** Days past due at which reminders go out, e.g. [7, 14, 30]. */
  reminderDays: number[];
  /** Escalate subject/body tone as the reminder stage increases. */
  escalatingTone: boolean;
  lateFee: LateFeePolicy;
}

export const DEFAULT_DUNNING_CONFIG: DunningConfig = {
  enabled: true,
  reminderDays: [7, 14, 30],
  escalatingTone: true,
  lateFee: {
    enabled: false,
    type: "percent",
    amount: 1.5,
    graceDays: 30,
    recurring: "monthly",
  },
};

export interface DunningReminder {
  invoiceId: ID;
  invoiceNumber: string;
  /** Which schedule day triggered this reminder. */
  reminderDay: number;
  /** 0-based index into the (sorted) reminderDays schedule. */
  stage: number;
  daysOverdue: number;
  amountDue: number;
  subject: string;
  body: string;
}

/** Whether money has been, or may be about to be, paid online for an invoice. */
export type OnlinePayment = "none" | "in_progress" | "recorded";

export type OverdueSkipReason =
  | "not_found" | "not_sent" | "not_overdue" | "reminders_off" | "nothing_owed" | "not_an_invoice"
  | "payment_recorded" | "payment_in_progress"
  | "before_first_run" | "grace_period" | "terms_not_confirmed" | "before_terms" | "before_last_change"
  | "already_charged" | "rate_too_high" | "cap_reached" | "other_currency" | "month_missed"
  | "history_not_kept" | "failed";

export interface OverdueSkip {
  /** "invoice" means the run left the whole invoice alone. */
  item: "invoice" | "reminder" | "late_fee";
  reason: OverdueSkipReason;
  /** One sentence a customer can read. */
  message: string;
  reminderDay?: number;
  /** The next moment a fee can fall due (ms epoch), when there is one. */
  nextAt?: number;
}

export interface OverduePlan {
  /** First run to see this invoice overdue: emit `onInvoiceOverdue` once. */
  newlyOverdue: boolean;
  /** Schedule days to record now. */
  reminderDays: number[];
  lateFee: { amount: number; description: string } | null;
  skipped: OverdueSkip[];
}

/** Whole days between two ms timestamps (floored, never negative). */
export function daysBetween(fromMs: number, toMs: number): number {
  return Math.max(0, Math.floor((toMs - fromMs) / MS_PER_DAY));
}

/** Is this invoice currently overdue? Only "sent" invoices can be overdue. */
export function isOverdue(invoice: Invoice, nowMs: number): boolean {
  return invoice.status === "sent" && invoice.dueDate < nowMs;
}

const MONTH = 30 * MS_PER_DAY;
const LATE_FEE_LABEL = "Late fee (";
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const skipInvoice = (reason: OverdueSkipReason, message: string): OverduePlan =>
  ({ newlyOverdue: false, reminderDays: [], lateFee: null, skipped: [{ item: "invoice", reason, message }] });

// Not Intl: this also runs inside Convex functions.
const SYMBOLS: Record<string, string> = { USD: "$", EUR: "\u20ac", GBP: "\u00a3" };
const WHOLE_UNIT_CURRENCIES = new Set(["JPY", "KRW", "VND", "CLP", "ISK"]);
const decimals = (currency: string) => (WHOLE_UNIT_CURRENCIES.has(currency) ? 0 : 2);
const roundFor = (currency: string, n: number) => {
  const factor = 10 ** decimals(currency);
  return Math.round((n + Number.EPSILON) * factor) / factor;
};
const formatAmount = (amount: number, currency: string) =>
  `${SYMBOLS[currency] ?? `${currency} `}${amount.toFixed(decimals(currency))}`;

/**
 * When the first late fee falls due: once the due date and every grace day are
 * over. Due dates are stored as the start of their day. Exactly midnight UTC
 * means a date was given without a time zone, so wait until that day has ended
 * everywhere; otherwise a client in California could be charged on the due date.
 */
export function firstLateFeeAt(dueDate: number, graceDays: number): number {
  const dayOver = dueDate % MS_PER_DAY === 0 ? 1.5 * MS_PER_DAY : MS_PER_DAY;
  return dueDate + dayOver + graceDays * MS_PER_DAY;
}

/** One sentence saying what these terms charge, to show before they are saved. `currency` is for the amounts of money. */
export function describeLateFee(policy: LateFeePolicy, currency: string): string {
  const amount = policy.type === "flat" ? formatAmount(policy.amount, currency) : `${policy.amount}% of the invoice total`;
  const times = policy.recurring === "once" ? "once" : "every 30 days";
  const grace = policy.graceDays === 0 ? "starting the day after the due date" : `after ${policy.graceDays} grace day${policy.graceDays === 1 ? "" : "s"}`;
  const cap = policy.maxTotal === undefined ? "with no maximum" : `up to ${formatAmount(policy.maxTotal, currency)} per invoice`;
  return `Overdue invoices${namesMoney(policy) ? ` in ${currency}` : ""} are charged ${amount}, ${times}, ${grace}, ${cap}.`;
}

/**
 * What a percentage is taken of: the invoice without the late fees already on it.
 * A fee line the customer reworded is found by its recorded amount. A line that
 * only looks like one makes the next fee smaller, never larger.
 */
function totalBeforeLateFees(invoice: Invoice): number {
  const recorded = (invoice.lateFeeApplications ?? []).map((fee) => fee.amount);
  const manual = invoice.lineItems.filter((line) => line.sourceType === "manual" || line.sourceType === undefined);
  const labelled = manual.filter((line) => line.description.startsWith(LATE_FEE_LABEL));
  const take = (amount: number) => {
    const at = recorded.indexOf(amount);
    if (at >= 0) recorded.splice(at, 1);
    return at >= 0;
  };
  labelled.forEach((line) => take(line.amount));
  const reworded = manual.filter((line) => !labelled.includes(line) && take(line.amount));
  return Math.max(0, invoice.total - [...labelled, ...reworded].reduce((sum, line) => sum + line.amount, 0));
}

/** The late fee due right now, or why there is none. */
function planLateFee(invoice: Invoice, policy: LateFeePolicy, now: number, workspaceCurrency: string): Pick<OverduePlan, "lateFee" | "skipped"> {
  const skipped: OverdueSkip[] = [];
  if (!policy.enabled || policy.amount <= 0) return { lateFee: null, skipped };
  const monthly = policy.recurring === "monthly";
  const firstAt = firstLateFeeAt(invoice.dueDate, policy.graceDays);
  // Each fee belongs to one 30-day period; a run only ever charges for the period it runs in.
  const period = monthly ? Math.floor((now - firstAt) / MONTH) : 0;
  const dueAt = firstAt + Math.max(0, period) * MONTH;
  const next = monthly ? { nextAt: dueAt + MONTH } : {};
  const later = monthly ? ` The next one can fall due on ${day(dueAt + MONTH)}.` : "";
  const skip = (reason: OverdueSkipReason, message: string, extra: { nextAt?: number } = next) => {
    skipped.push({ item: "late_fee", reason, message, ...extra });
    return { lateFee: null, skipped };
  };

  if (now < firstAt) {
    return skip("grace_period", `No late fee yet: the grace period ends on ${day(firstAt)}.`, { nextAt: firstAt });
  }
  const { appliesFrom, currency: termsCurrency } = policy;
  if (appliesFrom === undefined || termsCurrency === undefined) {
    return skip("terms_not_confirmed", "No late fee: your late-fee terms were saved before fees worked here. Check them and turn late fees on again in Settings to start.", {});
  }

  const applied = invoice.lateFeeApplications ?? [];
  const last = applied.reduce((latest, fee) => Math.max(latest, fee.appliedAt), 0);
  if (monthly) {
    let missed = 0;
    for (let p = 0; p < period; p++) {
      const from = firstAt + p * MONTH;
      if (from >= Math.max(appliesFrom, invoice.createdAt) && !applied.some((fee) => fee.appliedAt >= from && fee.appliedAt < from + MONTH)) missed++;
    }
    if (missed > 0) {
      skipped.push({ item: "late_fee", reason: "month_missed",
        message: `${missed} earlier monthly fee${missed === 1 ? " was" : "s were"} not charged, because no run added ${missed === 1 ? "it" : "them"} at the time. Missed months are not charged later.` });
    }
  }

  if (!monthly && applied.length > 0) return skip("already_charged", "No late fee: the one-time fee has already been charged.");
  if (monthly && (applied.length > period || last >= dueAt)) return skip("already_charged", `No late fee: this month's fee has already been charged.${later}`);
  if (dueAt < appliesFrom) {
    return skip("before_terms", `No late fee: it fell due on ${day(dueAt)}, before you turned on or last changed your late-fee terms on ${day(appliesFrom)}.${later}`);
  }
  if (dueAt < invoice.updatedAt) {
    return skip("before_last_change", `No late fee: it fell due on ${day(dueAt)}, before this invoice was last sent or changed on ${day(invoice.updatedAt)}.${later}`);
  }

  // A late run and then an early one could charge two periods on one day. Half a
  // period apart loses nothing for anyone who runs at least every two weeks.
  // Moving the grace days moves the periods, so after a change wait a whole one.
  const gap = appliesFrom > last ? MONTH : MONTH / 2;
  if (monthly && last > 0 && now - last < gap) {
    const again = Math.min(last + gap, dueAt + MONTH);
    return skip("already_charged", `No late fee: one was charged on ${day(last)}, less than ${gap / MS_PER_DAY} days ago. The next one can be charged on ${day(again)}.`, { nextAt: again });
  }

  if (policy.type === "percent" && policy.amount > MAX_LATE_FEE_PERCENT) {
    return skip("rate_too_high", `No late fee: your rate is ${policy.amount}%, and more than ${MAX_LATE_FEE_PERCENT}% is never charged. Correct it in Settings.`, {});
  }

  const currency = (invoice.currency ?? workspaceCurrency).toUpperCase();
  // The app shows such an invoice in the workspace currency, but its client sees and pays USD.
  if (namesMoney(policy) && invoice.currency === undefined && currency !== "USD") {
    return skip("other_currency", `No late fee: this invoice names no currency, and your client sees it in USD. Revise it, set its currency and send it again; fees in ${termsCurrency} that fall due after that can then be charged.`, {});
  }
  if (namesMoney(policy) && currency !== termsCurrency) {
    return skip("other_currency", `No late fee: your late-fee amounts are in ${termsCurrency} and this invoice is in ${currency}.`, {});
  }

  const owed = totalBeforeLateFees(invoice);
  if (roundFor(currency, owed) <= 0) {
    return skip("nothing_owed", "No late fee: the amounts left on this invoice match late fees charged before, and a fee is not charged on a fee.", {});
  }

  let amount = roundFor(currency, policy.type === "flat" ? policy.amount : (owed * policy.amount) / 100);
  if (policy.maxTotal !== undefined) {
    const left = roundFor(currency, policy.maxTotal - applied.reduce((sum, fee) => sum + fee.amount, 0));
    if (left <= 0) return skip("cap_reached", `No late fee: this invoice has reached your maximum of ${formatAmount(policy.maxTotal, currency)}.`, {});
    amount = Math.min(amount, left);
  }
  if (amount <= 0) return { lateFee: null, skipped };
  const basis = policy.type === "flat" ? formatAmount(policy.amount, currency) : `${policy.amount}%`;
  return { lateFee: { amount, description: `${LATE_FEE_LABEL}${basis}, ${daysBetween(invoice.dueDate, now)} days overdue)` }, skipped };
}

export interface OverdueContext {
  now: number;
  /** When a run first worked in this workspace (`firstOverdueRun`); `now` if none has. */
  firstRunAt: number;
  payment: OnlinePayment;
  /** The workspace currency, for invoices that name none. */
  currency: string;
}

/** When a run first recorded anything in this workspace, read from its invoices. */
export function firstOverdueRun(invoices: Invoice[]): number | undefined {
  const times = invoices.flatMap((i) => [
    ...(i.overdueNotifiedAt !== undefined ? [i.overdueNotifiedAt] : []),
    ...(i.reminderLog ?? []).map((r) => r.sentAt),
  ]);
  return times.length > 0 ? times.reduce((a, b) => Math.min(a, b)) : undefined;
}

/** Document types, typed freely by customers, that do not ask for money. "Tax invoice / receipt" does. */
const NOT_AN_INVOICE = /\b(credit[ -]?(note|memo)s?|pro[ -]?forma|estimates?|quotes?|quotations?)\b|^(?!.*invoice).*\b(receipts?|refunds?)\b/i;

/** Everything a run should do to one invoice right now, and what it must not. */
export function planOverdue(invoice: Invoice, config: DunningConfig, ctx: OverdueContext): OverduePlan {
  const { now } = ctx;
  if (!config.enabled) return skipInvoice("reminders_off", "Reminders are turned off in Settings.");
  if (invoice.status !== "sent") return skipInvoice("not_sent", `This invoice is ${invoice.status}. Only sent invoices get reminders or late fees.`);
  if (!isOverdue(invoice, now)) return skipInvoice("not_overdue", "This invoice is not overdue.");
  if (NOT_AN_INVOICE.test(invoice.invoiceType ?? "")) {
    return skipInvoice("not_an_invoice", `This document is a "${invoice.invoiceType}", which does not ask for payment, so it gets no reminder and no late fee.`);
  }
  if (roundFor((invoice.currency ?? ctx.currency).toUpperCase(), invoice.total) <= 0) {
    return skipInvoice("nothing_owed", "Nothing is owed on this invoice, so it gets no reminder and no late fee.");
  }
  if (ctx.payment === "recorded") {
    return skipInvoice("payment_recorded", "A payment is recorded for this invoice, so nothing was added. If it is settled, mark it paid.");
  }
  if (ctx.payment === "in_progress") {
    return skipInvoice("payment_in_progress", "An online payment was started for this invoice and Tallyhand has not heard that it was paid or has expired, so nothing was added. Until it does, every run skips this invoice. If your client has paid, mark it paid.");
  }

  const skipped: OverdueSkip[] = [];
  const recorded = new Set((invoice.reminderLog ?? []).map((r) => r.reminderDay));
  const reminderDays: number[] = [];
  for (const reminderDay of reminderSchedule(config)) {
    const dueAt = invoice.dueDate + reminderDay * MS_PER_DAY;
    if (dueAt > now || recorded.has(reminderDay)) continue;
    if (dueAt < Math.max(ctx.firstRunAt, invoice.createdAt)) {
      skipped.push({ item: "reminder", reason: "before_first_run", reminderDay,
        message: `The ${reminderDay}-day reminder fell due on ${day(dueAt)}, before ${dueAt < ctx.firstRunAt ? "your first reminder run" : "this invoice was created"}, so it was not recorded.` });
    } else reminderDays.push(reminderDay);
  }
  const fee = planLateFee(invoice, config.lateFee, now, ctx.currency);
  return {
    newlyOverdue: recorded.size === 0 && invoice.overdueNotifiedAt === undefined,
    reminderDays,
    lateFee: fee.lateFee,
    skipped: [...skipped, ...fee.skipped],
  };
}

/**
 * The stored change for a plan; empty when there is nothing to do. `updatedAt`
 * moves only with a fee: payments use it as the invoice's revision, and a
 * reminder does not change what is owed.
 */
export function overduePatch(invoice: Invoice, plan: OverduePlan, now: number): Partial<Invoice> {
  const { lateFee } = plan;
  const fee: InvoiceLineItem | null = lateFee && {
    id: newId("li"), description: lateFee.description, quantity: 1, rate: lateFee.amount, amount: lateFee.amount, sourceType: "manual",
  };
  return {
    ...(plan.newlyOverdue ? { overdueNotifiedAt: now } : {}),
    ...(plan.reminderDays.length > 0
      ? { reminderLog: [...(invoice.reminderLog ?? []), ...plan.reminderDays.map((reminderDay) => ({ reminderDay, sentAt: now }))] }
      : {}),
    ...(fee
      ? {
          lineItems: [...invoice.lineItems, fee],
          subtotal: roundFor("USD", invoice.subtotal + fee.amount),
          total: roundFor("USD", invoice.total + fee.amount),
          lateFeeApplications: [...(invoice.lateFeeApplications ?? []), { appliedAt: now, amount: fee.amount }],
          updatedAt: Math.max(now, invoice.updatedAt + 1),
        }
      : {}),
  };
}

/** The same decision for every storage backend: the plan, the change to store, and the invoice after it. */
export function settlePlan(invoice: Invoice, settings: Settings, ctx: Omit<OverdueContext, "currency">) {
  const plan = planOverdue(invoice, settings.dunning, { ...ctx, currency: settings.invoice.defaultCurrency || "USD" });
  const patch = overduePatch(invoice, plan, ctx.now);
  return { plan, patch, invoice: { ...invoice, ...patch } };
}

const TONES: Array<{
  subject: (name: string, num: string, days: number) => string;
  body: (name: string, num: string, amount: string, days: number) => string;
}> = [
  {
    subject: (_n, num) => `Friendly reminder: invoice ${num} is due`,
    body: (name, num, amount, days) =>
      `Hi ${name},\n\nJust a friendly nudge — invoice ${num} for ${amount} was due ${days} day${days === 1 ? "" : "s"} ago. If you've already paid, please ignore this note.\n\nThanks!`,
  },
  {
    subject: (_n, num) => `Payment overdue: invoice ${num}`,
    body: (name, num, amount, days) =>
      `Hi ${name},\n\nInvoice ${num} for ${amount} is now ${days} days overdue. Please arrange payment at your earliest convenience, or reply if there's an issue we should know about.\n\nThanks,`,
  },
  {
    subject: (_n, num, days) => `Final notice: invoice ${num} (${days} days overdue)`,
    body: (name, num, amount, days) =>
      `Hi ${name},\n\nThis is a final notice: invoice ${num} for ${amount} is ${days} days overdue. Please remit payment immediately to avoid further action, including late fees where applicable.\n\nRegards,`,
  },
];

/**
 * Render a reminder for a stage. When `escalatingTone` is false every
 * stage uses the friendly first template.
 */
export function renderReminder(args: {
  clientName: string;
  invoiceNumber: string;
  amountDue: number;
  daysOverdue: number;
  stage: number;
  escalatingTone: boolean;
  currency?: string;
}): { subject: string; body: string } {
  const toneIndex = args.escalatingTone
    ? Math.min(args.stage, TONES.length - 1)
    : 0;
  const tone = TONES[toneIndex];
  const amount = formatAmount(args.amountDue, (args.currency ?? "USD").toUpperCase());
  return {
    subject: tone.subject(args.clientName, args.invoiceNumber, args.daysOverdue),
    body: tone.body(
      args.clientName,
      args.invoiceNumber,
      amount,
      args.daysOverdue,
    ),
  };
}

const reminderSchedule = (config: DunningConfig) =>
  Array.from(new Set(config.reminderDays)).filter((d) => Number.isFinite(d) && d >= 0).sort((a, b) => a - b);

/** The reminders a plan records, written out with the amount owed after it. */
export function planReminders(invoice: Invoice, plan: OverduePlan, settings: Settings, clientName: string, now: number): DunningReminder[] {
  const schedule = reminderSchedule(settings.dunning);
  const daysOverdue = daysBetween(invoice.dueDate, now);
  return plan.reminderDays.map((reminderDay) => {
    const stage = schedule.indexOf(reminderDay);
    return {
      invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, reminderDay, stage, daysOverdue, amountDue: invoice.total,
      ...renderReminder({ clientName, invoiceNumber: invoice.invoiceNumber, amountDue: invoice.total, daysOverdue, stage,
        escalatingTone: settings.dunning.escalatingTone, currency: (invoice.currency ?? settings.invoice.defaultCurrency) || "USD" }),
    };
  });
}
