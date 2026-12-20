import type { Task } from "@/core/entities";
import { elapsedMinutes, isRunning } from "@/core/billable-work";

/**
 * Mark a running timer so its stored `durationMinutes: 0` does not read as a
 * finished zero-hour entry. Finished entries are returned as they are.
 *
 * The web app (which sends x-tallyhand-sync) gets the stored shape: it builds
 * its export from this list, and restoring rejects fields that are not stored.
 */
export function withRunningTime(req: Request, task: Task): Task & { isRunning?: true; elapsedMinutes?: number } {
  if (!isRunning(task) || req.headers.has("x-tallyhand-sync")) return task;
  return { ...task, isRunning: true, elapsedMinutes: elapsedMinutes(task) };
}
