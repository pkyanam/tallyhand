/**
 * Which time entries and expenses may go on a new invoice. One selection for
 * the web app, the API, both recurring schedulers and the CLI (which bundles
 * this file, so keep its imports relative and type-only).
 */
import type { InvoiceLineItem } from "./entities";

export type EntryKind = "task" | "expense";
export interface SourceRef { kind: EntryKind; id: string }
export const refKey = (ref: SourceRef): string => `${ref.kind}:${ref.id}`;

/** Entries referenced by these lines. Manual lines reference nothing. */
export function sourceRefs(lineItems: unknown): SourceRef[] {
  if (!Array.isArray(lineItems)) return [];
  return (lineItems as InvoiceLineItem[]).flatMap((line) =>
    line?.sourceId && (line.sourceType === "task" || line.sourceType === "expense")
      ? [{ kind: line.sourceType, id: line.sourceId }]
      : []);
}

/** Every entry held by a non-void invoice, mapped to the invoice holding it. */
export function heldEntries<I extends { id: string; status: string; lineItems: unknown }>(
  invoices: I[], exceptInvoiceId?: string,
): Map<string, I> {
  const held = new Map<string, I>();
  for (const invoice of invoices) {
    // "void" is not a status yet; when it is, voided invoices stop holding work.
    if (invoice.id === exceptInvoiceId || invoice.status === "void") continue;
    for (const ref of sourceRefs(invoice.lineItems)) {
      const key = refKey(ref);
      const current = held.get(key);
      // Old data can list an entry twice: an issued invoice outranks a draft.
      if (!current || (current.status === "draft" && invoice.status !== "draft")) held.set(key, invoice);
    }
  }
  return held;
}

/** A timer that has not been stopped: no end yet, so nothing to bill. */
export const isRunning = (task: { endAt?: number | null }): boolean => !task.endAt;

/** Whole minutes a running timer has been going. */
export const elapsedMinutes = (task: { startAt: number }, nowMs: number = Date.now()): number =>
  Math.max(0, Math.round((nowMs - task.startAt) / 60_000));

interface TaskLike { id: string; projectId: string; endAt?: number | null; isBilled?: boolean }
interface ExpenseLike { id: string; projectId?: string; clientId?: string; isBilled?: boolean }
interface ProjectLike { id: string; clientId: string }

/**
 * Work that is ready to bill: finished, not billed and not on any invoice,
 * drafts included. An expense belongs to its own client, else its project's client.
 */
export function selectBillableWork<T extends TaskLike, E extends ExpenseLike>(
  work: { tasks: T[]; expenses: E[]; projects: ProjectLike[]; invoices: Parameters<typeof heldEntries>[0] },
  scope: { clientId?: string; projectId?: string } = {},
): { tasks: T[]; expenses: E[] } {
  const clientOf = new Map(work.projects.map((p) => [p.id, p.clientId]));
  const held = heldEntries(work.invoices);
  const inScope = (clientId: string | undefined, projectId: string | undefined) =>
    (!scope.clientId || clientId === scope.clientId) && (!scope.projectId || projectId === scope.projectId);
  return {
    tasks: work.tasks.filter((t) => !isRunning(t) && !t.isBilled && !held.has(`task:${t.id}`)
      && clientOf.has(t.projectId) && inScope(clientOf.get(t.projectId), t.projectId)),
    expenses: work.expenses.filter((e) => !e.isBilled && !held.has(`expense:${e.id}`)
      && inScope(e.clientId ?? (e.projectId ? clientOf.get(e.projectId) : undefined), e.projectId)),
  };
}
