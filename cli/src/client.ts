/**
 * TallyhandClient — thin typed wrapper around the Tallyhand REST API v1.
 *
 * Conventions (must stay in sync with track B's server):
 * - Base URL is normalized to always end in /api/v1.
 * - Auth: `Authorization: Bearer <token>` on every route except
 *   GET /health and GET /openapi.json.
 * - Envelope: success -> { data, meta? }, error -> { error: { code, message } }.
 * - Pagination: ?limit (default 50, max 200) & cursor (opaque). Pass
 *   { all: true } to auto-follow cursors until null.
 * - POST/PATCH/PUT requests always carry an Idempotency-Key header (safe for
 *   agents that retry).
 * - Money: the API uses dollars for `amount`/`rate`/line-item fields (matches
 *   the Tallyhand domain); fields literally named `*Cents` (retainer
 *   amountCents) are integer cents.
 * - Times: ms epoch everywhere.
 * - Open timer convention: a task whose `endAt` is missing or 0 is a running
 *   timer. `timer start` creates such a task; `timer stop` patches endAt.
 */

import { extensionModels, type ExtensionEntity } from "./extension-models.js";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* config resolution: flags > env > ~/.tallyhand/config.json          */
/* ------------------------------------------------------------------ */

export const CONFIG_PATH = join(homedir(), ".tallyhand", "config.json");

export interface FileConfig {
  apiUrl?: string;
  token?: string;
  oauth?: import("./oauth-login.js").OAuthCredentials;
}

export function readFileConfig(path = CONFIG_PATH): FileConfig {
  try {
    if (!existsSync(path)) return {};
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return {
      apiUrl: typeof raw.apiUrl === "string" ? raw.apiUrl : undefined,
      token: typeof raw.token === "string" ? raw.token : undefined,
      oauth: raw.oauth && typeof raw.oauth === "object" ? raw.oauth : undefined,
    };
  } catch {
    return {};
  }
}

export function writeFileConfig(patch: FileConfig, path = CONFIG_PATH): void {
  const cur = readFileConfig(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(
    temp,
    JSON.stringify({ ...cur, ...patch }, null, 2) + "\n",
    { mode: 0o600, flag: "wx" },
  );
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

export interface ResolvedConfig {
  baseUrl: string;
  token?: string;
  tokenProvider?: (forceRefresh?: boolean) => Promise<string>;
}

export function resolveConfig(flags: {
  apiUrl?: string;
  token?: string;
}, configPath = CONFIG_PATH): ResolvedConfig {
  const file = readFileConfig(configPath);
  const apiUrl =
    flags.apiUrl ??
    process.env.TALLYHAND_API_URL ??
    file.apiUrl ??
    "http://localhost:3000";
  const token =
    flags.token ?? process.env.TALLYHAND_API_TOKEN ?? file.token ?? undefined;
  const oauth = file.oauth;
  if (!token && oauth && oauth.origin === new URL(apiUrl).origin) {
    return { baseUrl: apiUrl, token: oauth.accessToken, tokenProvider: async force => {
      const { oauthAccessToken } = await import("./oauth-login.js");
      return oauthAccessToken(apiUrl, force, configPath);
    } };
  }
  return { baseUrl: apiUrl, token };
}

/* ------------------------------------------------------------------ */
/* client                                                             */
/* ------------------------------------------------------------------ */

export interface RequestOpts {
  all?: boolean; // auto-follow pagination
  [key: string]: unknown;
}

function normalizeBaseUrl(raw: string): string {
  const stripped = raw.trim().replace(/\/+$/, "");
  return /\/api\/v1$/.test(stripped) ? stripped : `${stripped}/api/v1`;
}

function pathId(id: string): string {
  if (!id || id === "." || id === "..") throw new Error("Invalid record id");
  return encodeURIComponent(id);
}

export class TallyhandClient {
  readonly baseUrl: string;
  private readonly token?: string;
  private readonly tokenProvider?: (forceRefresh?: boolean) => Promise<string>;
  private readonly timing: boolean;
  private readonly signal?: AbortSignal;
  private readonly fetcher: typeof fetch;

  constructor(opts: { baseUrl: string; token?: string; timing?: boolean; signal?: AbortSignal; fetcher?: typeof fetch; tokenProvider?: (forceRefresh?: boolean) => Promise<string> }) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.token = opts.token;
    this.tokenProvider = opts.tokenProvider;
    this.timing = opts.timing ?? false;
    this.signal = opts.signal;
    this.fetcher = opts.fetcher ?? fetch;
  }

  get hasToken(): boolean {
    return !!this.token;
  }

  private async authorizedFetch(url: URL, init: RequestInit): Promise<Response> {
    let response = await this.fetcher(url, { ...init, redirect: "error" });
    if (response.status === 401 && this.tokenProvider) {
      const token = await this.tokenProvider(true);
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      response = await this.fetcher(url, { ...init, headers, redirect: "error" });
    }
    return response;
  }

  private dryRunQuery(opts?: { dryRun?: boolean }): Record<string, string> | undefined {
    return opts?.dryRun ? { dry_run: "true" } : undefined;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | boolean | undefined>,
    envelope = false,
    idempotencyKey?: string,
    financialGrant?: string,
  ): Promise<any> {
    const url = new URL(this.baseUrl + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") {
          url.searchParams.append(k, String(v));
        }
      }
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "tallyhand-cli/0.1.0",
    };
    const token = this.tokenProvider ? await this.tokenProvider() : this.token;
    if (token) headers["Authorization"] = `Bearer ${token}`;
    if (financialGrant) headers["X-Tally-Financial-Grant"] = financialGrant;
    if (method === "POST" || method === "PATCH" || method === "PUT") {
      headers["Idempotency-Key"] = idempotencyKey ?? randomUUID();
    }

    const started = performance.now();
    let res: Response;
    try {
      res = await this.authorizedFetch(url, {
        method,
        signal: this.signal,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      const msg = "network request failed";
      throw new ApiError(
        0,
        "connection_failed",
        `Could not reach ${url.origin} — is the Tallyhand server running? (${msg})`,
      );
    }

    const headersReceived = performance.now();
    if (res.ok && res.headers.get("content-type")?.split(";")[0].trim() === "application/pdf") {
      await res.body?.cancel();
      // Not a public link: the address answers only to the same credentials.
      return { contentType: "application/pdf", downloadUrl: url.toString(), requiresAuthorization: true };
    }
    const text = await res.text();
    if (this.timing) console.error(JSON.stringify({ timing: { method, path, status: res.status,
      roundTripMs: Math.round(performance.now() - started), responseHeadersMs: Math.round(headersReceived - started), bodyReadMs: Math.round(performance.now() - headersReceived), serverTiming: res.headers.get("server-timing") } }));
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const code =
        json && typeof json === "object" && json.error?.code
          ? String(json.error.code)
          : `http_${res.status}`;
      const message =
        json && typeof json === "object" && json.error?.message
          ? String(json.error.message)
          : text || res.statusText || `HTTP ${res.status}`;
      throw new ApiError(res.status, code, message, json?.error?.details);
    }
    if (envelope) return json;
    if (json && typeof json === "object" && "data" in json) return json.data;
    return json;
  }

  /** Follow cursor pagination until exhausted. Returns the concatenated items. */
  private async listAll(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): Promise<any[]> {
    const items: any[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 100; i++) {
      const url = new URL(this.baseUrl + path);
      if (query) {
        for (const [k, v] of Object.entries(query)) {
          if (v !== undefined && v !== null && v !== "")
            url.searchParams.append(k, String(v));
        }
      }
      url.searchParams.set("limit", "200");
      if (cursor) url.searchParams.set("cursor", cursor);
      const headers: Record<string, string> = {
        "User-Agent": "tallyhand-cli/0.1.0",
      };
      const token = this.tokenProvider ? await this.tokenProvider() : this.token;
    if (token) headers["Authorization"] = `Bearer ${token}`;
      const started = performance.now();
      let res: Response;
      try {
        res = await this.authorizedFetch(url, { headers, signal: this.signal });
      } catch (err) {
        const msg = "network request failed";
        throw new ApiError(
          0,
          "connection_failed",
          `Could not reach ${url.origin} — is the Tallyhand server running? (${msg})`,
        );
      }
      const json = (await res.json().catch(() => null)) as any;
      if (this.timing) console.error(JSON.stringify({ timing: { method: "GET", path, status: res.status,
        roundTripMs: Math.round(performance.now() - started), serverTiming: res.headers.get("server-timing") } }));
      if (!res.ok) {
        throw new ApiError(
          res.status,
          json?.error?.code ?? `http_${res.status}`,
          json?.error?.message ?? res.statusText,
          json?.error?.details,
        );
      }
      const page = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json)
          ? json
          : [];
      items.push(...page);
      const next = json?.meta?.nextCursor ?? null;
      if (!next) break;
      cursor = next;
    }
    return items;
  }

  extensionList(entity: ExtensionEntity, params: RequestOpts = {}) { const { all, ...query } = params; return all ? this.list(`/${extensionModels[entity].path}`, params) : this.request("GET", `/${extensionModels[entity].path}`, undefined, query as Record<string, string | number | boolean | undefined>, true); }
  extensionGet(entity: ExtensionEntity, id: string) { return this.request("GET", `/${extensionModels[entity].path}/${pathId(id)}`); }
  extensionCreate(entity: ExtensionEntity, input: unknown) { return this.request("POST", `/${extensionModels[entity].path}`, input); }
  extensionUpdate(entity: ExtensionEntity, id: string, input: unknown) { return this.request("PATCH", `/${extensionModels[entity].path}/${pathId(id)}`, input); }
  extensionDelete(entity: ExtensionEntity, id: string, dryRun = true) { return this.request("DELETE", `/${extensionModels[entity].path}/${pathId(id)}`, undefined, { dry_run: dryRun }); }
  extensionBulk(entity: ExtensionEntity, items: unknown[]) { return this.request("POST", `/${extensionModels[entity].path}/bulk`, { items }); }
  requestWorkspaceOperation(input: { method: string; path: string; body?: unknown; idempotencyKey?: string; dryRun?: boolean; query?: Record<string, string | number | boolean> }) {
    const method = input.method.toUpperCase();
    if (!["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD"].includes(method)) throw new Error("Unsupported workspace method");
    const path = input.path.replace(/^\/api\/v1(?=\/)/, "");
    if (!path.startsWith("/") || path.startsWith("//") || /[?#\\]/.test(path)) throw new Error("Invalid workspace path");
    let decoded: string;
    try { decoded = decodeURIComponent(path); } catch { throw new Error("Invalid workspace path"); }
    if (/[?#\\%]/.test(decoded) || decoded.split("/").some(part => part === "." || part === "..")) throw new Error("Invalid workspace path");
    if (!/^\/(clients|projects|tasks|expenses|invoices|settings|recurring-schedules|retainers|data|mileage|contracts|tax-payments|rate-cards|profile|capabilities|controls|share-links|dunning|scheduler|onboarding|changes|requests)(\/|$)/.test(decoded)) throw new Error("Unsupported workspace resource");
    if (input.idempotencyKey && (!/^[A-Za-z0-9_-]{1,128}$/.test(input.idempotencyKey))) throw new Error("Invalid idempotency key");
    return this.request(method, path, input.body, { ...input.query, ...(input.dryRun === undefined ? {} : { dry_run: input.dryRun }) }, false, input.idempotencyKey);
  }

  requestFinancialOperation(input: { action: "timeline" | "payments" | "reconcile" | "checkout"; invoiceId?: string; grant: string; operationId?: string; cancelUrl?: string; limit?: number; cursor?: string; paymentCursor?: string; providerCursors?: Record<string, string> }) {
    if (!input.grant.trim()) throw new Error("An explicit financial grant is required");
    if (input.action === "checkout") {
      if (!input.invoiceId || !input.operationId || !/^[A-Za-z0-9_-]{1,128}$/.test(input.operationId)) {
        throw new Error("Checkout requires invoiceId and a stable operationId");
      }
      return this.request("POST", "/stripe/payment-links", {
        invoiceId: input.invoiceId, cancelUrl: input.cancelUrl,
      }, undefined, false, input.operationId, input.grant);
    }
    const path = input.action === "timeline"
      ? `/financial/invoices/${pathId(input.invoiceId ?? "")}`
      : `/financial/${input.action}`;
    const query = {
      limit: input.limit, cursor: input.cursor, payment_cursor: input.paymentCursor,
      provider_cursors: input.providerCursors ? JSON.stringify(input.providerCursors) : undefined,
    };
    return this.request(input.action === "reconcile" ? "POST" : "GET", path, undefined, query, false, undefined, input.grant);
  }

  onboarding(intent?: "time_tracking" | "invoicing") { return this.request("GET", "/onboarding", undefined, { intent }); }
  configureOnboarding(input: { settings: Record<string, unknown>; dryRun?: boolean; intent?: "time_tracking" | "invoicing" }) { return this.request("POST", "/onboarding", input); }
  profile() { return this.request("GET", "/profile"); }
  capabilities() { return this.request("GET", "/capabilities"); }
  listShares() { return this.request("GET", "/share-links"); }
  createShare(input: unknown) { return this.request("POST", "/share-links", input); }
  revokeShare(id: string) { return this.request("DELETE", `/share-links/${pathId(id)}`); }
  shareApprovals(id: string) { return this.request("GET", `/share-links/${pathId(id)}/approvals`); }
  dunning(opts: { dryRun?: boolean; invoiceIds?: string[] } = {}) { return this.request("POST", "/dunning/run", { invoiceIds: opts.invoiceIds }, { dry_run: opts.dryRun !== false }); }
  controlLink(control: string) { return this.request("GET", "/controls", undefined, { control }); }

  private list(
    path: string,
    params?: RequestOpts,
  ): Promise<any> {
    const { all, ...query } = params ?? {};
    if (all) return this.listAll(path, query as Record<string, any>);
    return this.request("GET", path, undefined, query as Record<string, any>);
  }

  /* -- meta ---------------------------------------------------------- */
  health(): Promise<any> {
    return this.request("GET", "/health");
  }

  /* -- clients -------------------------------------------------------- */
  listClients(params?: RequestOpts): Promise<any> {
    return this.list("/clients", params);
  }
  createClient(input: Record<string, unknown>): Promise<any> {
    return this.request("POST", "/clients", input);
  }
  getClient(id: string): Promise<any> {
    return this.request("GET", `/clients/${pathId(id)}`);
  }
  updateClient(id: string, patch: Record<string, unknown>): Promise<any> {
    return this.request("PATCH", `/clients/${pathId(id)}`, patch);
  }
  deleteClient(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("DELETE", `/clients/${pathId(id)}`, undefined, this.dryRunQuery(opts));
  }

  /* -- projects -------------------------------------------------------- */
  listProjects(params?: RequestOpts): Promise<any> {
    return this.list("/projects", params);
  }
  createProject(input: Record<string, unknown>): Promise<any> {
    return this.request("POST", "/projects", input);
  }
  getProject(id: string): Promise<any> {
    return this.request("GET", `/projects/${pathId(id)}`);
  }
  updateProject(id: string, patch: Record<string, unknown>): Promise<any> {
    return this.request("PATCH", `/projects/${pathId(id)}`, patch);
  }
  deleteProject(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("DELETE", `/projects/${pathId(id)}`, undefined, this.dryRunQuery(opts));
  }

  /* -- tasks ----------------------------------------------------------- */
  listTasks(params?: RequestOpts): Promise<any> {
    return this.list("/tasks", params);
  }
  createTask(input: Record<string, unknown>): Promise<any> {
    return this.request("POST", "/tasks", input);
  }
  getTask(id: string): Promise<any> {
    return this.request("GET", `/tasks/${pathId(id)}`);
  }
  updateTask(id: string, patch: Record<string, unknown>): Promise<any> {
    return this.request("PATCH", `/tasks/${pathId(id)}`, patch);
  }
  deleteTask(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("DELETE", `/tasks/${pathId(id)}`, undefined, this.dryRunQuery(opts));
  }
  bulkCreateTasks(items: Record<string, unknown>[]): Promise<any> {
    return this.request("POST", "/tasks/bulk", { items });
  }

  /* -- expenses -------------------------------------------------------- */
  listExpenses(params?: RequestOpts): Promise<any> {
    return this.list("/expenses", params);
  }
  createExpense(input: Record<string, unknown>): Promise<any> {
    return this.request("POST", "/expenses", input);
  }
  getExpense(id: string): Promise<any> {
    return this.request("GET", `/expenses/${pathId(id)}`);
  }
  updateExpense(id: string, patch: Record<string, unknown>): Promise<any> {
    return this.request("PATCH", `/expenses/${pathId(id)}`, patch);
  }
  deleteExpense(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("DELETE", `/expenses/${pathId(id)}`, undefined, this.dryRunQuery(opts));
  }
  bulkCreateExpenses(items: Record<string, unknown>[]): Promise<any> {
    return this.request("POST", "/expenses/bulk", { items });
  }

  /* -- invoices -------------------------------------------------------- */
  listInvoices(params?: RequestOpts): Promise<any> {
    return this.list("/invoices", params);
  }
  createInvoice(input: Record<string, unknown>): Promise<any> {
    return this.request("POST", "/invoices", input);
  }
  getInvoice(id: string): Promise<any> {
    return this.request("GET", `/invoices/${pathId(id)}`);
  }
  updateInvoice(id: string, patch: Record<string, unknown>): Promise<any> {
    return this.request("PATCH", `/invoices/${pathId(id)}`, patch);
  }
  deleteInvoice(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("DELETE", `/invoices/${pathId(id)}`, undefined, this.dryRunQuery(opts));
  }
  sendInvoice(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("POST", `/invoices/${pathId(id)}/send`, undefined, this.dryRunQuery(opts));
  }
  markInvoicePaid(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("POST", `/invoices/${pathId(id)}/paid`, undefined, this.dryRunQuery(opts));
  }

  /* -- recurring schedules --------------------------------------------- */
  listSchedules(params?: RequestOpts): Promise<any> {
    return this.list("/recurring-schedules", params);
  }
  createSchedule(input: Record<string, unknown>, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("POST", "/recurring-schedules", input, opts?.dryRun ? { dry_run: true } : undefined);
  }
  getSchedule(id: string): Promise<any> {
    return this.request("GET", `/recurring-schedules/${pathId(id)}`);
  }
  updateSchedule(id: string, patch: Record<string, unknown>): Promise<any> {
    return this.request("PATCH", `/recurring-schedules/${pathId(id)}`, patch);
  }
  deleteSchedule(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("DELETE", `/recurring-schedules/${pathId(id)}`, undefined, this.dryRunQuery(opts));
  }
  runSchedule(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("POST", `/recurring-schedules/${pathId(id)}/run`, undefined, this.dryRunQuery(opts));
  }
  runScheduler(opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("POST", "/scheduler/run", undefined, this.dryRunQuery(opts));
  }

  /* -- retainers -------------------------------------------------------- */
  listRetainers(params?: RequestOpts): Promise<any> {
    return this.list("/retainers", params);
  }
  createRetainer(input: Record<string, unknown>): Promise<any> {
    return this.request("POST", "/retainers", input);
  }
  getRetainer(id: string): Promise<any> {
    return this.request("GET", `/retainers/${pathId(id)}`);
  }
  updateRetainer(id: string, patch: Record<string, unknown>): Promise<any> {
    return this.request("PATCH", `/retainers/${pathId(id)}`, patch);
  }
  deleteRetainer(id: string, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("DELETE", `/retainers/${pathId(id)}`, undefined, this.dryRunQuery(opts));
  }

  /** Atomic, owner-scoped cloud backup and restore (Convex). */
  backup(): Promise<{ bundle: Record<string, unknown>; revision: number }> {
    return this.request("GET", "/data");
  }
  replaceData(input: { action: "import" | "reset"; expectedRevision: number; confirmation: string; bundle?: unknown }): Promise<any> {
    return this.request("POST", "/data", input);
  }

  /* -- settings --------------------------------------------------------- */
  getSettings(): Promise<any> {
    return this.request("GET", "/settings");
  }
  updateSettings(patch: Record<string, unknown>, opts?: { dryRun?: boolean }): Promise<any> {
    return this.request("PATCH", "/settings", patch, opts?.dryRun ? { dry_run: true } : undefined);
  }
}
