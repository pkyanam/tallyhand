/**
 * SERVER ONLY — never import from client components.
 *
 * Recurring-invoice scheduler: turns due RecurringSchedules into draft
 * invoices. Used by POST /api/v1/scheduler/run and
 * POST /api/v1/recurring-schedules/[id]/run.
 *
 * Date math comes from the canonical `computeNextRun` in
 * `src/core/recurring.ts` (UTC calendar math, month-end clamping). The
 * catch-up policy in `advanceAfterRun` is scheduler-level policy: when a
 * schedule is past due, the next run advances straight to the first future
 * slot instead of generating one invoice per missed slot.
 *
 * Scheduler semantics (deliberate deviation from the UI flow, documented):
 * the manual invoice flow creates a draft and only marks source tasks/
 * expenses billed when the invoice is *sent*. The scheduler runs unattended,
 * so it marks its sources billed at generation time (isBilled + invoiceId).
 * Work already on any invoice, drafts included, is never swept. Drafts still
 * need a human/agent to review and send.
 */
import { withInvoiceLinks } from "@/server/invoice-links";
import { createDraftInvoice } from "@/core/billing-workflows";
import { sourceRefs } from "@/core/billable-work";
import { computeDueDate, invoiceTotals } from "@/core/invoice";
import { newInvoicePublicToken } from "@/core/id";
import { scheduleLineItems } from "@/core/schedule-lines";
import type { Invoice } from "@/core/entities";
import type { StorageProvider } from "@/core/storage";
import { computeNextRun } from "@/core/recurring";
import type { RecurringSchedule } from "@/core/recurring";

/**
 * The provider surface the scheduler needs. The canonical StorageProvider
 * already includes the recurring/retainer methods, so this is just an alias
 * kept for readability at the route call sites.
 */
export type RecurringCapableProvider = StorageProvider;

export interface ScheduleRunResult {
  scheduleId: string;
  /** Invoice created, or null when nothing was billable. */
  invoiceId: string | null;
  /** "empty" when the run found nothing to bill (still counts as an occurrence). */
  skipped: "empty" | null;
  nextRunAt: number;
  occurrences: number;
  status: RecurringSchedule["status"];
}

/**
 * Advance a schedule past one run: count the occurrence, move nextRunAt,
 * apply end conditions. Date steps use the canonical `computeNextRun` from
 * `@/core/recurring`; the catch-up loop is scheduler policy (see module
 * docstring) so a long-overdue schedule doesn't emit an invoice per missed
 * slot.
 */
function advanceAfterRun(
  schedule: RecurringSchedule,
  nowMs: number,
): Pick<RecurringSchedule, "occurrences" | "nextRunAt" | "lastRunAt" | "status"> {
  const occurrences = schedule.occurrences + 1;
  let nextRunAt = computeNextRun(schedule.nextRunAt, schedule.frequency, schedule.interval);
  // Catch up past-due slots without generating an invoice per missed slot.
  let guard = 0;
  while (nextRunAt <= nowMs && guard++ < 1200) {
    nextRunAt = computeNextRun(nextRunAt, schedule.frequency, schedule.interval);
  }
  let status = schedule.status;
  if (
    (schedule.maxOccurrences != null && occurrences >= schedule.maxOccurrences) ||
    (schedule.endDate != null && nextRunAt > schedule.endDate)
  ) {
    status = "ended";
  }
  return { occurrences, nextRunAt, lastRunAt: nowMs, status };
}

/** Create the draft for one run, or undefined when there is nothing to bill. */
async function generateDraft(
  provider: RecurringCapableProvider,
  schedule: RecurringSchedule,
  nowMs: number,
): Promise<Invoice | undefined> {
  const lineItems = await scheduleLineItems(provider, schedule);
  if (lineItems.length === 0) return undefined;
  const settings = await provider.getSettings();
  const { subtotal, total } = invoiceTotals(lineItems);
  return createDraftInvoice(provider, {
    clientId: schedule.clientId,
    issueDate: nowMs,
    dueDate: computeDueDate(nowMs, settings.invoice.paymentTermsDays),
    status: "draft",
    lineItems,
    subtotal,
    total,
    notes: `Auto-generated from recurring schedule "${schedule.name}". Review before sending.`,
    publicToken: newInvoicePublicToken(),
    cloudLinkEnabled: true,
  });
}

/** Execute a single schedule run: maybe create a draft invoice, always advance. */
export async function runSchedule(
  provider: RecurringCapableProvider,
  schedule: RecurringSchedule,
  nowMs: number = Date.now(),
): Promise<ScheduleRunResult> {
  const invoice = await generateDraft(provider, schedule, nowMs).catch((error: unknown) => {
    // Another request took some of this work between the read and the write.
    // Sweep again: what it took is no longer ready to bill.
    if ((error as { status?: number } | null)?.status !== 409) throw error;
    return generateDraft(provider, schedule, nowMs);
  });

  if (invoice) {
    // The draft already holds this work. Marking it billed as well keeps it
    // out of "unbilled" lists while the unattended draft waits for review.
    for (const { kind, id } of sourceRefs(invoice.lineItems)) {
      const claim = { isBilled: true, invoiceId: invoice.id };
      await (kind === "task" ? provider.updateTask(id, claim) : provider.updateExpense(id, claim));
    }
    await withInvoiceLinks(invoice, true);
  }

  const advanced = advanceAfterRun(schedule, nowMs);
  await provider.updateRecurringSchedule(schedule.id, advanced);

  return {
    scheduleId: schedule.id,
    invoiceId: invoice?.id ?? null,
    skipped: invoice ? null : "empty",
    nextRunAt: advanced.nextRunAt,
    occurrences: advanced.occurrences,
    status: advanced.status,
  };
}

/** Run one schedule by id (force-run: works even if not due or paused). Returns null when missing. */
export async function runScheduleNow(
  provider: RecurringCapableProvider,
  scheduleId: string,
  nowMs: number = Date.now(),
): Promise<ScheduleRunResult | null> {
  const schedule = await provider.getRecurringSchedule(scheduleId);
  if (!schedule) return null;
  return runSchedule(provider, schedule, nowMs);
}

/** Run every active schedule whose nextRunAt is due. */
export async function runDueSchedules(
  provider: RecurringCapableProvider,
  nowMs: number = Date.now(),
): Promise<{ generated: string[]; results: ScheduleRunResult[] }> {
  const due = (await provider.listRecurringSchedules("active")).filter(
    (s) => s.nextRunAt <= nowMs,
  );
  const results: ScheduleRunResult[] = [];
  const generated: string[] = [];
  for (const schedule of due) {
    const result = await runSchedule(provider, schedule, nowMs);
    results.push(result);
    if (result.invoiceId) generated.push(result.invoiceId);
  }
  return { generated, results };
}
