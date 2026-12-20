/** Line items one recurring-schedule run produces: shared by the server run, its dry-run preview and the browser run. */
import { newId } from "./id";
import { selectBillableWork } from "./billable-work";
import { buildUnbilledLineItems, computeLineAmount } from "./invoice";
import type { InvoiceLineItem } from "./entities";
import type { RecurringSchedule } from "./recurring";
import type { StorageProvider } from "./storage";

export async function scheduleLineItems(
  provider: StorageProvider,
  schedule: RecurringSchedule,
): Promise<InvoiceLineItem[]> {
  if (schedule.mode === "fixed") {
    return schedule.lineItems.map((li) => ({
      id: newId("li"),
      description: li.description,
      quantity: li.quantity,
      rate: li.rate,
      amount: computeLineAmount(li.quantity, li.rate),
      sourceType: "manual" as const,
    }));
  }
  const [tasks, expenses, projects, clients, invoices, rateCards] = await Promise.all([
    provider.listUnbilledTasks(),
    provider.listExpenses(),
    provider.listProjects(),
    provider.listClients(true),
    provider.listInvoices(),
    provider.listRateCards?.() ?? [],
  ]);
  const work = selectBillableWork({ tasks, expenses, projects, invoices }, schedule);
  return buildUnbilledLineItems(
    work.tasks,
    work.expenses,
    new Map(projects.map((p) => [p.id, p])),
    new Map(clients.map((c) => [c.id, c])),
    rateCards,
  );
}
