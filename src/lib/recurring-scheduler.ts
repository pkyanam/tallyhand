import { newInvoicePublicToken } from "@/core/id";
import { advanceSchedule } from "@/core/recurring";
import { computeDueDate, invoiceTotals } from "@/core/invoice";
import { scheduleLineItems } from "@/core/schedule-lines";
import {
  expenseRepo,
  getStorageProvider,
  recurringScheduleRepo,
  settingsRepo,
  taskRepo,
} from "@/lib/db/repos";
import { createInvoiceDraft } from "@/lib/invoice-helpers";
import type { Invoice } from "@/core/entities";
import type { RecurringSchedule } from "@/core/recurring";

export interface RecurringScheduleRunResult {
  generated: Invoice[];
  skipped: { scheduleId: string; scheduleName: string; reason: string }[];
}

/** Control-flow for "skip this schedule, but it's not a failure". */
class ScheduleSkip extends Error {}

/**
 * Generate draft invoices for due recurring schedules.
 *
 * - Without `onlyScheduleId`: runs every `active` schedule whose `nextRunAt`
 *   has passed. Each due schedule produces at most one invoice per run;
 *   cadence stays anchored to the previous `nextRunAt`.
 * - With `onlyScheduleId`: "run now" — generates for that schedule regardless
 *   of due date or paused status (ended schedules are still refused).
 *
 * Generated invoices are drafts; the source tasks/expenses are claimed
 * (`isBilled: true`, `invoiceId` set) so they can't be billed twice. A
 * failing schedule is reported in `skipped` and never aborts the run.
 */
export async function runDueRecurringSchedules(
  nowMs: number = Date.now(),
  onlyScheduleId?: string,
): Promise<RecurringScheduleRunResult> {
  const generated: Invoice[] = [];
  const skipped: RecurringScheduleRunResult["skipped"] = [];

  let schedules: RecurringSchedule[];
  if (onlyScheduleId) {
    const one = await recurringScheduleRepo.get(onlyScheduleId);
    schedules = one ? [one] : [];
  } else {
    schedules = await recurringScheduleRepo.list("active");
  }

  for (const s of schedules) {
    try {
      if (s.status === "ended") {
        throw new ScheduleSkip("schedule has ended");
      }
      if (!onlyScheduleId && (s.status !== "active" || s.nextRunAt > nowMs)) {
        continue;
      }
      const invoice = await generateInvoiceForSchedule(s, nowMs);
      generated.push(invoice);
      const { patch } = advanceSchedule(s, nowMs);
      await recurringScheduleRepo.update(s.id, patch);
    } catch (err) {
      skipped.push({
        scheduleId: s.id,
        scheduleName: s.name,
        reason: err instanceof Error ? err.message : "Unknown error",
      });
    }
  }

  return { generated, skipped };
}

/** Fixed lines that are blank or zero are template leftovers, not charges. */
const withoutBlankLines = (s: RecurringSchedule): RecurringSchedule => ({
  ...s,
  lineItems: s.lineItems
    .filter((l) => l.description.trim().length > 0 && l.quantity > 0)
    .map((l) => ({ ...l, description: l.description.trim() })),
});

async function generateInvoiceForSchedule(
  s: RecurringSchedule,
  nowMs: number,
): Promise<Invoice> {
  const lineItems = await scheduleLineItems(getStorageProvider(), withoutBlankLines(s));
  if (lineItems.length === 0) {
    throw new ScheduleSkip(
      s.mode === "fixed"
        ? "schedule has no line items"
        : "nothing unbilled to invoice",
    );
  }

  const settings = await settingsRepo.get();
  const { subtotal, total } = invoiceTotals(lineItems);
  const invoice = await createInvoiceDraft({
    clientId: s.clientId,
    issueDate: nowMs,
    dueDate: computeDueDate(nowMs, settings.invoice.paymentTermsDays),
    status: "draft",
    lineItems,
    subtotal,
    total,
    notes: `Auto-generated from recurring schedule "${s.name}".`,
    publicToken: newInvoicePublicToken(),
  });

  // The draft already holds this work. Marking it billed as well keeps it out
  // of "unbilled" lists while the unattended draft waits for review.
  for (const li of lineItems) {
    if (!li.sourceId) continue;
    if (li.sourceType === "task") {
      await taskRepo.update(li.sourceId, {
        isBilled: true,
        invoiceId: invoice.id,
      });
    } else if (li.sourceType === "expense") {
      await expenseRepo.update(li.sourceId, {
        isBilled: true,
        invoiceId: invoice.id,
      });
    }
  }

  return invoice;
}
