import type { Client, Invoice, Project, Task } from "./entities";
import { heldEntries } from "./billable-work";
import { priceTask, sumMoney } from "./pricing";
import type { RateCard } from "./rate-cards";

export interface ProjectSummary {
  project: Project;
  client?: Client;
  archived: boolean;
  trackedMinutes: number;
  readyToInvoiceMinutes: number;
  /** What a new draft for the ready time would charge, before tax. */
  readyToInvoiceAmount: number;
  reservedMinutes: number;
  lastActivityAt: number | null;
}

/** Draft invoice lines reserve time too; don't encourage billing it twice. */
export function summarizeProjects(projects: Project[], clients: Client[], tasks: Task[], invoices: Invoice[], rateCards: RateCard[] = []): ProjectSummary[] {
  const clientsById = new Map(clients.map((client) => [client.id, client]));
  const held = heldEntries(invoices);
  const byProject = new Map<string, Task[]>();
  for (const task of tasks) {
    const rows = byProject.get(task.projectId) ?? [];
    rows.push(task);
    byProject.set(task.projectId, rows);
  }
  return projects.map((project) => {
    const client = clientsById.get(project.clientId);
    let trackedMinutes = 0, readyToInvoiceMinutes = 0, reservedMinutes = 0;
    const readyAmounts: number[] = [];
    let lastActivityAt: number | null = null;
    for (const task of byProject.get(project.id) ?? []) {
      if (Number.isFinite(task.startAt)) lastActivityAt = Math.max(lastActivityAt ?? task.startAt, task.startAt);
      if (task.endAt <= 0 || !Number.isFinite(task.durationMinutes) || task.durationMinutes <= 0) continue;
      trackedMinutes += task.durationMinutes;
      if (task.isBilled) continue;
      if (task.invoiceId || held.has(`task:${task.id}`)) reservedMinutes += task.durationMinutes;
      else {
        readyToInvoiceMinutes += task.durationMinutes;
        readyAmounts.push(priceTask(task, project, client, rateCards).amount);
      }
    }
    return { project, client, archived: project.archived || client?.archived === true,
      trackedMinutes, readyToInvoiceMinutes, readyToInvoiceAmount: sumMoney(readyAmounts), reservedMinutes, lastActivityAt };
  }).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.project.name.localeCompare(b.project.name));
}
