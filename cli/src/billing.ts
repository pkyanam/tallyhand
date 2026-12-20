/**
 * Billing for the CLI and the MCP server. Selection and prices come from the
 * app's own core modules (bundled here), so both always show the same money.
 */
import { elapsedMinutes, heldEntries, isRunning, selectBillableWork } from "../../src/core/billable-work.js";
import { expenseLine, priceExpense, priceQuantity, priceTask, priceTotals, sumMoney, taskLine } from "../../src/core/pricing.js";
import type { ExtensionEntity } from "./extension-models.js";
import type { RateCard } from "../../src/core/rate-cards.js";

/** Minimal structural API surface billing helpers need. */
export interface BillingApi {
  listTasks(p?: any): Promise<any>;
  listExpenses(p?: any): Promise<any>;
  listProjects(p?: any): Promise<any>;
  listClients(p?: any): Promise<any>;
  listInvoices?(p?: any): Promise<any>;
  extensionList?(entity: ExtensionEntity, p?: any): Promise<any>;
}

export interface LineItemInput {
  description: string;
  quantity: number;
  rate: number;
  amount?: number;
  markupPercent?: number;
  sourceType?: "task" | "expense" | "manual";
  sourceId?: string;
  /** Per-line tax rate as a percent (e.g. 8.5 = 8.5% of amount). */
  taxRate?: number;
  /** Per-line tax label override. */
  taxLabel?: string;
}

/** Price a hand-typed line. */
export const computeLineAmount = (quantity: number, rate: number): number => priceQuantity(quantity, rate);

export const taskToLineItem = (task: any, project?: any, client?: any, rateCards?: RateCard[]): LineItemInput =>
  taskLine({ ...task, name: task.name ?? "Time entry" }, project, client, rateCards);

export const expenseToLineItem = (expense: any): LineItemInput =>
  expenseLine({ ...expense, amount: expense.amount ?? 0, category: expense.category ?? "Expense" });

export interface UnbilledOptions {
  clientId?: string;
  projectId?: string;
}

export interface UnbilledRow {
  clientId: string;
  clientName: string;
  projectId: string;
  projectName: string;
  taskCount: number;
  expenseCount: number;
  minutes: number;
  taskAmount: number;
  expenseAmount: number;
  /** Timers still running here. Not billable yet, so not in the totals above. */
  runningTimers: number;
  runningMinutes: number;
}

/** Servers without rate cards answer 404 or 501; any other failure must not turn into a wrong price. */
async function listRateCards(api: BillingApi): Promise<RateCard[]> {
  if (!api.extensionList) return [];
  try {
    const cards = await api.extensionList("rate-cards", { all: true });
    return Array.isArray(cards) ? cards : [];
  } catch (error) {
    if ([404, 501].includes((error as { status?: number } | null)?.status ?? 0)) return [];
    throw error;
  }
}

/** Finished work that is not billed and not on any invoice, with what is needed to price it. */
async function loadUnbilled(api: BillingApi, opts: UnbilledOptions) {
  const [tasks, expenses, projects, clients, invoices, rateCards] = await Promise.all([
    api.listTasks({ all: true, isBilled: false }) as Promise<any[]>,
    api.listExpenses({ all: true, isBilled: false }) as Promise<any[]>,
    api.listProjects({ all: true }) as Promise<any[]>,
    // Archived clients still owe for their work, and still have a rate.
    api.listClients({ all: true, includeArchived: true }) as Promise<any[]>,
    (api.listInvoices?.({ all: true }) ?? []) as Promise<any[]> | any[],
    listRateCards(api),
  ]);
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const clientById = new Map(clients.map((c) => [c.id, c]));
  // Same scope rules as finished work, so a timer is reported where it will bill.
  const running = selectBillableWork<any, any>({
    tasks: tasks.filter(isRunning).map((t) => ({ ...t, endAt: t.startAt })), expenses: [], projects, invoices: [] }, opts).tasks;
  return {
    running,
    ...selectBillableWork<any, any>({ tasks, expenses, projects, invoices: invoices as Parameters<typeof heldEntries>[0] }, opts),
    rateCards,
    ownerOf: (entry: any) => {
      const project = entry.projectId ? projectById.get(entry.projectId) : undefined;
      return { project, client: clientById.get(entry.clientId ?? project?.clientId) };
    },
  };
}

/**
 * Aggregate unbilled work grouped by client/project, priced as a new draft
 * would be. Running timers are counted separately, never as zero hours.
 */
export async function collectUnbilled(
  api: BillingApi,
  opts: UnbilledOptions = {},
): Promise<UnbilledRow[]> {
  const { tasks, expenses, running, rateCards, ownerOf } = await loadUnbilled(api, opts);
  const groups = new Map<string, UnbilledRow>();
  const rowFor = (entry: any): UnbilledRow => {
    const { client, project } = ownerOf(entry);
    const key = `${client?.id ?? "?"}::${project?.id ?? "?"}`;
    let row = groups.get(key);
    if (!row) {
      row = {
        clientId: client?.id ?? "",
        clientName: client?.name ?? "(unknown client)",
        projectId: project?.id ?? "",
        projectName: project?.name ?? "(unknown project)",
        taskCount: 0,
        expenseCount: 0,
        minutes: 0,
        taskAmount: 0,
        expenseAmount: 0,
        runningTimers: 0,
        runningMinutes: 0,
      };
      groups.set(key, row);
    }
    return row;
  };

  for (const task of tasks) {
    const row = rowFor(task), { client, project } = ownerOf(task);
    row.taskCount += 1;
    row.minutes += task.durationMinutes ?? 0;
    row.taskAmount = sumMoney([row.taskAmount, priceTask(task, project, client, rateCards).amount]);
  }
  for (const timer of running) {
    const row = rowFor(timer);
    row.runningTimers += 1;
    row.runningMinutes += elapsedMinutes(timer);
  }
  for (const expense of expenses) {
    const row = rowFor(expense);
    row.expenseCount += 1;
    row.expenseAmount = sumMoney([row.expenseAmount, priceExpense(expense.amount ?? 0)]);
  }

  return [...groups.values()].sort((a, b) =>
    a.clientName.localeCompare(b.clientName),
  );
}

/**
 * Build draft-invoice line items from unbilled work for a client
 * (optionally scoped to a project). Returns the items plus how many tasks
 * and expenses they were built from.
 */
export async function buildUnbilledLineItems(
  api: BillingApi,
  opts: { clientId: string; projectId?: string },
): Promise<{ lineItems: LineItemInput[]; taskCount: number; expenseCount: number }> {
  const { tasks, expenses, rateCards, ownerOf } = await loadUnbilled(api, opts);
  return {
    lineItems: [
      ...tasks.map((task) => {
        const { client, project } = ownerOf(task);
        return taskToLineItem(task, project, client, rateCards);
      }),
      ...expenses.map(expenseToLineItem),
    ],
    taskCount: tasks.length,
    expenseCount: expenses.length,
  };
}

/** Sum line items -> { subtotal, total }; total = subtotal + tax rounded per line. */
export function invoiceTotals(lineItems: LineItemInput[]): {
  subtotal: number;
  total: number;
} {
  const { subtotal, total } = priceTotals(lineItems.map((li) => ({
    amount: li.amount ?? computeLineAmount(li.quantity, li.rate),
    taxRate: li.taxRate,
  })));
  return { subtotal, total };
}
