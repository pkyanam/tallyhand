/** Shared seed + call helpers for the billing-correctness route tests (synthetic data only). */
import { expect } from "vitest";
import { dataOf, jsonBody, makeRequest, readJson } from "./helpers";
import { POST as clientsPost } from "../clients/route";
import { POST as projectsPost } from "../projects/route";
import { POST as tasksPost } from "../tasks/route";
import { GET as taskGet, PATCH as taskPatch, DELETE as taskDelete } from "../tasks/[id]/route";
import { POST as expensesPost } from "../expenses/route";
import { GET as expenseGet, PATCH as expensePatch } from "../expenses/[id]/route";
import { POST as invoicesPost } from "../invoices/route";
import { GET as invoiceGet, PATCH as invoicePatch, DELETE as invoiceDelete } from "../invoices/[id]/route";
import { POST as invoiceSend } from "../invoices/[id]/send/route";
import { POST as invoicePaid } from "../invoices/[id]/paid/route";
import { POST as schedulesPost } from "../recurring-schedules/route";
import { POST as scheduleRun } from "../recurring-schedules/[id]/run/route";
import type { Expense, Invoice, Task } from "@/core/entities";

export const T0 = Date.UTC(2026, 8, 21, 14);
export const HOUR = 3_600_000;

export interface Result<T> {
  status: number;
  data: T;
  error?: { code: string; message: string; details?: unknown };
}

const at = (id: string) => ({ params: Promise.resolve({ id }) });
async function unwrap<T>(res: Response): Promise<Result<T>> {
  const { status, body } = await readJson(res);
  return { status, data: dataOf<T>(body ?? {}), error: (body as { error?: Result<T>["error"] } | null)?.error };
}
const req = (method: string, body?: unknown, query = "", headers?: Record<string, string>) =>
  makeRequest(`/api/v1/x${query}`, { method, ...(body === undefined ? {} : { body: jsonBody(body) }), headers });

export const api = {
  createClient: async (input: object) => unwrap<{ id: string }>(await clientsPost(req("POST", input))),
  createProject: async (input: object) => unwrap<{ id: string }>(await projectsPost(req("POST", input))),
  createTask: async (input: object) => unwrap<Task>(await tasksPost(req("POST", input))),
  getTask: async (id: string) => unwrap<Task>(await taskGet(req("GET"), at(id))),
  patchTask: async (id: string, patch: object) => unwrap<Task>(await taskPatch(req("PATCH", patch), at(id))),
  deleteTask: async (id: string) => unwrap<null>(await taskDelete(req("DELETE"), at(id))),
  createExpense: async (input: object) => unwrap<Expense>(await expensesPost(req("POST", input))),
  getExpense: async (id: string) => unwrap<Expense>(await expenseGet(req("GET"), at(id))),
  patchExpense: async (id: string, patch: object) => unwrap<Expense>(await expensePatch(req("PATCH", patch), at(id))),
  createInvoice: async (input: object) => unwrap<Invoice>(await invoicesPost(req("POST", input))),
  getInvoice: async (id: string) => unwrap<Invoice>(await invoiceGet(req("GET"), at(id))),
  patchInvoice: async (id: string, patch: object) => unwrap<Invoice>(await invoicePatch(req("PATCH", patch), at(id))),
  deleteInvoice: async (id: string) => unwrap<null>(await invoiceDelete(req("DELETE"), at(id))),
  send: async (id: string, query = "") => unwrap<Invoice>(await invoiceSend(req("POST", {}, query), at(id))),
  paid: async (id: string) => unwrap<Invoice>(await invoicePaid(req("POST", {}), at(id))),
  createSchedule: async (input: object) => unwrap<{ id: string }>(await schedulesPost(req("POST", input))),
  runSchedule: async (id: string, query = "") =>
    unwrap<{ invoiceId: string | null; skipped: string | null }>(await scheduleRun(req("POST", {}, query), at(id))),
};

export async function seed(rate = 100) {
  const client = await api.createClient({ name: "Synthetic Co", defaultRate: rate });
  const project = await api.createProject({ clientId: client.data.id, name: "Synthetic project" });
  expect(project.status).toBe(201);
  return { clientId: client.data.id, projectId: project.data.id };
}
export async function seedTask(projectId: string, minutes = 60, extra: object = {}) {
  const r = await api.createTask({ projectId, name: "Work", startAt: T0, endAt: T0 + minutes * 60_000, ...extra });
  expect(r.status).toBe(201);
  return r.data;
}
export const taskLine = (id: string, quantity = 1, rate = 100) =>
  ({ description: "Work", quantity, rate, sourceType: "task", sourceId: id });
export const draft = (clientId: string, lineItems: object[], extra: object = {}) =>
  api.createInvoice({ clientId, issueDate: T0, lineItems, ...extra });
