/**
 * SERVER ONLY — never import from client components.
 *
 * Reminder runs: record the reminders and late fees that are due, invoice by
 * invoice, and report what was done and what was skipped. Nothing is sent to
 * anyone. The rules live in @/core/dunning; storage applies them to each
 * invoice in one transaction with its payments (`StorageProvider.settleOverdue`),
 * so a run that stops half way can simply be repeated.
 */

import {
  firstOverdueRun,
  isOverdue,
  lateFeesOn,
  otherCurrencyNotice,
  planOverdue,
  planReminders,
  type DunningReminder,
  type OverdueSkip,
  type OverdueSkipReason,
} from "@/core/dunning";
import type { ID, Invoice, Settings } from "@/core/entities";
import { restoredNotice, workspaceCurrency } from "@/core/settings";
import type { OverdueSettlement, StorageProvider } from "@/core/storage";
import { pluginRegistry } from "@/plugins";

export interface DunningRunOptions {
  /** Preview only: compute actions without persisting or emitting hooks. */
  dryRun?: boolean;
  /** Override "now" (ms epoch), mainly for tests. */
  now?: number;
  /** Restrict the run to these invoice ids. */
  invoiceIds?: string[];
}

export interface DunningInvoiceResult {
  invoiceId: ID;
  invoiceNumber?: string;
  /** Reminder schedule days recorded by this run (or that would be, in a preview). */
  remindersRecorded: number[];
  /** Late fee added by this run; 0 when none. */
  lateFee: number;
  /** The invoice total after the run. */
  total?: number;
  /** Everything that was due or asked for and left alone, with the reason. */
  skipped: OverdueSkip[];
}

export interface DunningRunReport {
  dryRun: boolean;
  now: number;
  enabled: boolean;
  /** "paused": late fees are on in Settings, under terms never confirmed since fees began to work. */
  lateFeeStatus: "off" | "paused" | "on";
  /** What the customer should know about this run as a whole. */
  notice?: string;
  invoicesChecked: number;
  /** Overdue invoices this run did something to. */
  overdueCount: number;
  /** One entry per overdue invoice, and per invoice asked for by id. */
  invoices: DunningInvoiceResult[];
  reminders: DunningReminder[];
  lateFees: Array<{ invoiceId: ID; invoiceNumber: string; amount: number; description: string; total: number }>;
  newlyOverdue: Array<Pick<Invoice, "id" | "invoiceNumber" | "clientId">>;
}

const HISTORY_NOT_KEPT =
  "This storage cannot keep reminder history, so nothing was recorded or charged, and the same reminders will be listed on every run. Late fees need SQLite or the hosted service.";

/** For storage without `settleOverdue`: list the reminders that are due, and touch nothing. */
function listOnly(invoice: Invoice, settings: Settings, now: number): OverdueSettlement {
  const plan = planOverdue(invoice, { ...settings.dunning, lateFee: { ...settings.dunning.lateFee, enabled: false } },
    { now, firstRunAt: 0, payment: "none", currency: settings.invoice.defaultCurrency });
  return { invoice, plan: { ...plan, skipped: [...plan.skipped, { item: "invoice", reason: "history_not_kept", message: HISTORY_NOT_KEPT }] } };
}

const skippedInvoice = (invoiceId: ID, reason: OverdueSkipReason, message: string, invoice?: Invoice): DunningInvoiceResult => ({
  invoiceId, ...(invoice ? { invoiceNumber: invoice.invoiceNumber, total: invoice.total } : {}),
  remindersRecorded: [], lateFee: 0, skipped: [{ item: "invoice", reason, message }],
});

export async function runDunning(
  provider: StorageProvider,
  settings: Settings,
  opts: DunningRunOptions = {},
): Promise<DunningRunReport> {
  const now = opts.now ?? Date.now();
  const dryRun = opts.dryRun ?? false;
  const { enabled, lateFee } = settings.dunning;
  const lateFeeStatus = !lateFee.enabled ? "off" : lateFeesOn(lateFee) ? "on" : "paused";
  const currencyNotice = otherCurrencyNotice(lateFee, workspaceCurrency(settings));
  const report: DunningRunReport = {
    dryRun, now, enabled, lateFeeStatus,
    ...(!enabled ? { notice: "Reminders are turned off in Settings, so nothing was done." }
      : lateFeeStatus === "paused" ? { notice: "Late fees are paused and none will be charged: your terms were saved before fees worked here. Check them, then tick \"Apply late fees\" in Settings, or send enabled: false, then enabled: true, with the revision of a fresh read of the settings." }
      : currencyNotice ? { notice: currencyNotice }
      : restoredNotice(settings) ? { notice: restoredNotice(settings) } : {}),
    invoicesChecked: 0, overdueCount: 0, invoices: [], reminders: [], lateFees: [], newlyOverdue: [],
  };
  if (!enabled) return report;

  const all = await provider.listInvoices();
  const byId = new Map(all.map((i) => [i.id, i]));
  const sent = all.filter((i) => i.status === "sent");
  const firstRunAt = firstOverdueRun(all) ?? now;
  // Without ids a run looks at what is overdue; invoices asked for by id are always answered.
  const ids = opts.invoiceIds ? Array.from(new Set(opts.invoiceIds)) : sent.filter((i) => isOverdue(i, now)).map((i) => i.id);
  report.invoicesChecked = opts.invoiceIds ? ids.filter((id) => byId.get(id)?.status === "sent").length : sent.length;
  const clients = new Map((await provider.listClients(true)).map((c) => [c.id, c.name]));

  let worked = 0, failure: unknown;
  for (const id of ids) {
    const listed = byId.get(id);
    let settled: OverdueSettlement | undefined;
    try {
      settled = listed && (provider.settleOverdue
        ? await provider.settleOverdue(id, { now, firstRunAt, dryRun })
        : listOnly(listed, settings, now));
    } catch (error) {
      // One bad record must not hide what already happened to the others.
      failure ??= error;
      report.invoices.push(skippedInvoice(id, "failed", "This invoice could not be processed. Run again: a repeat never charges or records twice.", listed));
      continue;
    }
    worked++;
    if (!settled) {
      report.invoices.push(skippedInvoice(id, "not_found", "No invoice has this id."));
      continue;
    }
    const { plan, invoice } = settled;
    const { invoiceNumber } = invoice;
    const reminders = planReminders(invoice, plan, settings, clients.get(invoice.clientId) ?? "there", now);
    report.reminders.push(...reminders);
    if (plan.lateFee) report.lateFees.push({ invoiceId: id, invoiceNumber, ...plan.lateFee, total: invoice.total });
    if (plan.newlyOverdue) report.newlyOverdue.push({ id, invoiceNumber, clientId: invoice.clientId });
    if (reminders.length > 0 || plan.lateFee || plan.newlyOverdue) report.overdueCount++;
    report.invoices.push({ invoiceId: id, invoiceNumber, remindersRecorded: provider.settleOverdue ? plan.reminderDays : [], lateFee: plan.lateFee?.amount ?? 0,
      total: invoice.total, skipped: plan.skipped });
    // Already recorded, so it fires once. The registry logs a failing handler.
    if (plan.newlyOverdue && !dryRun) await pluginRegistry.emit("onInvoiceOverdue", invoice);
  }
  // Nothing worked: fail loudly, so a scheduled job shows up as broken.
  if (failure && worked === 0) throw failure;
  return report;
}
