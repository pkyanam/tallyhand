import type { Client, Project, Task } from "@/core/entities";
import { isRunning } from "@/core/billable-work";
import { addLocalDays, calendarMoment } from "@/core/datetime";
import { priceTask, sumMoney } from "@/core/pricing";
import type { RateCard } from "@/core/rate-cards";

export function tasksForDay(tasks: Task[], dayStartMs: number): Task[] {
  const dayEndMs = addLocalDays(dayStartMs, 1);
  return tasks
    .filter((task) => calendarMoment(task.startAt, task.createdAt) >= dayStartMs && calendarMoment(task.startAt, task.createdAt) < dayEndMs)
    .sort((a, b) => a.startAt - b.startAt);
}

export function weekDays(weekStartMs: number): number[] {
  return Array.from({ length: 7 }, (_, index) => addLocalDays(weekStartMs, index));
}

export type WeeklyTimesheetSummary = {
  totalMinutes: number;
  entryCount: number;
  unbilledMinutes: number;
  billedMinutes: number;
  unbilledAmount: number;
};

export function summarizeWeekTasks(
  tasks: Task[],
  projects: Project[],
  clients: Client[],
  rateCards: RateCard[] = [],
): WeeklyTimesheetSummary {
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const clientById = new Map(clients.map((client) => [client.id, client]));

  return tasks.reduce<WeeklyTimesheetSummary>(
    (summary, task) => {
      const project = projectById.get(task.projectId);
      const client = project ? clientById.get(project.clientId) : undefined;

      summary.totalMinutes += task.durationMinutes;
      summary.entryCount += 1;

      if (task.isBilled) {
        summary.billedMinutes += task.durationMinutes;
      } else if (!isRunning(task)) {
        summary.unbilledMinutes += task.durationMinutes;
        summary.unbilledAmount = sumMoney([summary.unbilledAmount, priceTask(task, project, client, rateCards).amount]);
      }

      return summary;
    },
    {
      totalMinutes: 0,
      entryCount: 0,
      unbilledMinutes: 0,
      billedMinutes: 0,
      unbilledAmount: 0,
    },
  );
}
