/**
 * API v1 dry-run previews for recurring-schedule runs (route-private:
 * `_lib` is not a route).
 *
 * Read-only mirror of the server scheduler's run logic: computes what
 * `POST /scheduler/run` (or `/recurring-schedules/[id]/run`) WOULD do —
 * line items, estimated total, advanced nextRunAt/occurrences — without
 * creating invoices, claiming sources, or advancing the schedule.
 *
 * Line items come from the same `scheduleLineItems` the real run uses. Only
 * the catch-up policy in `advanceAfterRun` is mirrored here by hand.
 */
import { invoiceTotals } from "@/core/invoice";
import { scheduleLineItems } from "@/core/schedule-lines";
import { computeNextRun } from "@/core/recurring";
import type { RecurringSchedule } from "@/core/recurring";
import type { StorageProvider } from "@/core/storage";

export interface ScheduleRunPreview {
  scheduleId: string;
  name: string;
  /** True when the run would create a draft invoice. */
  wouldCreateInvoice: boolean;
  lineItemCount: number;
  estimatedTotal: number;
  nextRunAt: number;
  occurrences: number;
  status: RecurringSchedule["status"];
}

/**
 * Compute the post-run schedule state without persisting it. Same catch-up
 * policy as the server: a past-due schedule jumps to the first future slot
 * instead of emitting one invoice per missed slot; end conditions
 * (maxOccurrences / endDate) flip status to "ended".
 */
function previewAdvance(
  schedule: RecurringSchedule,
  nowMs: number,
): Pick<RecurringSchedule, "occurrences" | "nextRunAt" | "status"> {
  const occurrences = schedule.occurrences + 1;
  let nextRunAt = computeNextRun(schedule.nextRunAt, schedule.frequency, schedule.interval);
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
  return { occurrences, nextRunAt, status };
}

/** Preview what running one schedule would do, without writing anything. */
export async function previewScheduleRun(
  provider: StorageProvider,
  schedule: RecurringSchedule,
  nowMs: number = Date.now(),
): Promise<ScheduleRunPreview> {
  const lineItems = await scheduleLineItems(provider, schedule);
  const { total } = invoiceTotals(lineItems);
  const advanced = previewAdvance(schedule, nowMs);
  return {
    scheduleId: schedule.id,
    name: schedule.name,
    wouldCreateInvoice: lineItems.length > 0,
    lineItemCount: lineItems.length,
    estimatedTotal: total,
    nextRunAt: advanced.nextRunAt,
    occurrences: advanced.occurrences,
    status: advanced.status,
  };
}

/** Preview every active schedule whose nextRunAt is due, without running. */
export async function previewDueSchedules(
  provider: StorageProvider,
  nowMs: number = Date.now(),
): Promise<ScheduleRunPreview[]> {
  const due = (await provider.listRecurringSchedules("active")).filter(
    (s) => s.nextRunAt <= nowMs,
  );
  const previews: ScheduleRunPreview[] = [];
  for (const schedule of due) {
    previews.push(await previewScheduleRun(provider, schedule, nowMs));
  }
  return previews;
}
