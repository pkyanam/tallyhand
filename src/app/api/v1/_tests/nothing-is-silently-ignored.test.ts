/**
 * The server never acts on a request while ignoring part of it: a preview flag
 * it will not honour, and any field it does not know, is refused by name before
 * anything changes. The sweeps load every route file, so a new route is covered
 * the day it is added.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("@/lib/auth/session", async (original) => ({
  ...(await original<object>()), requireSessionUserId: async () => "local", tryResolveSyncUserId: async () => "local" }));
vi.mock("@/lib/integrations/session-gate", async (original) => ({ ...(await original<object>()), integrationSession: async () => "local" }));
vi.mock("@/app/api/admin/require-admin", () => ({ requireAdmin: async () => ({ userId: "admin", directory: {} }) }));

vi.mock("@/lib/auth/users", async (original) => ({ ...(await original<object>()), getUserRole: async () => "member" }));

import { createMcpServer } from "../../../../../cli/src/mcp.js";
import { TallyhandClient } from "../../../../../cli/src/client.js";
import { dispatchWorkspaceApi } from "@/server/internal-api";
import { getServerProvider } from "@/server/provider";
import * as validation from "@/server/validation";
import { resetRateLimitsForTests } from "@/lib/share/rate-limit";
import { jsonBody, makeRequest, readJson, setupApiEnv, teardownApiEnv, TEST_TOKEN } from "./helpers";
import { api, draft, seed, T0 } from "./billing-fixture";

let db: string;
beforeAll(() => { db = setupApiEnv(); vi.stubEnv("APP_BASE_URL", "http://localhost"); });
afterAll(() => { teardownApiEnv(db); vi.unstubAllEnvs(); });

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const files = import.meta.glob<Record<string, unknown>>(["/src/app/api/**/route.ts"]);
/** Routes with no agent or user input to ignore, and why. */
const EXEMPT: Record<string, string> = {
  "/api/mcp": "a protocol endpoint; its tools are swept below",
  "/api/v1/stripe/webhook": "Stripe's own signed format",
  "/api/auth/builtin/request": "sign-in", "/api/auth/builtin/logout": "sign-in", "/api/auth/builtin/verify": "sign-in",
  "/api/internal/financial/recover": "the hosting scheduler, with its own secret",
  "/api/share/payment-status": "a read that uses POST to keep the token out of addresses",
};
const routes = Object.entries(files)
  .map(([file, load]) => ({ path: file.replace(/^\/src\/app/, "").replace(/\/route\.ts$/, ""), load }))
  .filter(({ path }) => !(path in EXEMPT));
const context = { params: Promise.resolve({ id: "missing", key: "missing" }) };
let calls = 0;
const call = async (handler: Handler, path: string, method: string, body?: unknown, headers?: Record<string, string>) =>
  readJson(await handler(makeRequest(path, { method, headers: { "x-tallyhand-sync": "1", "Idempotency-Key": `sweep-${++calls}`, ...headers },
    ...(body === undefined ? {} : { body: jsonBody(body) }) }), context));
const said = (result: { body: unknown }) => JSON.stringify(result.body);
async function eachWrite(check: (handler: Handler, path: string, method: string) => Promise<void>) {
  let count = 0;
  for (const { path, load } of routes) {
    const route = await load();
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      if (typeof route[method] !== "function") continue;
      count++;
      // Personal tokens exist only where people sign in.
      vi.stubEnv("TALLY_AUTH", path.includes("api-tokens") ? "builtin" : "none");
      await check(route[method] as Handler, path.replace(/\[\w+\]/g, "missing"), method);
    }
  }
  return count;
}

describe("every route that changes state", () => {
  it("refuses a preview flag it will not honour, wherever it is put", async () => {
    const count = await eachWrite(async (handler, path, method) => {
      const places: Array<[string, unknown?, Record<string, string>?]> = [
        [`${path}?dryRun=true`], [`${path}?dry_run=yes`], [`${path}?preview=true`], [path, undefined, { "X-Dry-Run": "true" }], [path, { dry_run: true }],
        // In the right place, but not plainly true or false: it must not be read as "not a preview".
        [`${path}?dry_run=TRUE`], [`${path}?dry_run=1`], [`${path}?dry_run=`], [`${path}?dry-run=on`],
        [`${path}?dry_run=false&dry_run=true`], [`${path}?dry_run=false&dry-run=true`]];
      if (!/\/(onboarding|dunning\/run)$/.test(path)) places.push([path, { dryRun: true }]); // these two document a body flag
      else places.push([path, { dryRun: "true" }], [path, { dryRun: 1 }], [path, { dryRun: null }]);
      for (const [address, body, headers] of places) {
        resetRateLimitsForTests();
        const result = await call(handler, address, method, body, headers);
        const label = `${method} ${address} ${JSON.stringify(body ?? headers ?? "")} -> ${said(result)}`;
        expect(result.status, label).toBe(400);
        expect(said(result), label).toMatch(/nothing was done/i);
      }
    });
    expect(count).toBeGreaterThan(45);
  });

  it("refuses a body that is not a JSON object, so that nothing is done with defaults", async () => {
    // These parse their own body with a strict schema (a bounded upload, public share forms, admin) and say so in their own words.
    const ownParser = (path: string) => /^\/api\/(share\/|admin\/|v1\/data$|v1\/oauth-clients$)/.test(path);
    // Bulk routes also take a bare array of items, and say so.
    const bulk = (path: string) => /\/bulk$/.test(path);
    const count = await eachWrite(async (handler, path, method) => {
      const bodies: Array<[string, string?]> = [
        ['{"a":1,}'], ["{'a': 1}"], ["a=1&b=2", "application/x-www-form-urlencoded"], ['"{\\"a\\":1}"'],
        ["null"], ["true"], ["7"], ['{"a":1,"a":2}'], ...(bulk(path) ? [] : [["[{}]"]] as Array<[string]>),
      ];
      for (const [body, type] of bodies) {
        resetRateLimitsForTests();
        const res = await handler(makeRequest(path, { method, body, headers: { "x-tallyhand-sync": "1", "Idempotency-Key": `raw-${++calls}`, "content-type": type ?? "application/json" } }), context);
        const result = await readJson(res), label = `${method} ${path} ${body} -> ${said(result)}`;
        expect(result.status, label).toBe(400);
        if (!ownParser(path)) expect(said(result), label).toMatch(/nothing was done/i);
      }
    });
    expect(count).toBeGreaterThan(45);
  });

  it("refuses an unknown query parameter or body field by name", async () => {
    await eachWrite(async (handler, path, method) => {
      resetRateLimitsForTests();
      const filtered = await call(handler, `${path}?bogusField=1`, method);
      expect(filtered.status, `${method} ${path} -> ${said(filtered)}`).toBe(400);
      expect(said(filtered), `${method} ${path}`).toContain("bogusField");
      const result = await call(handler, path, method, { bogusField: 1 });
      if (method === "PATCH" && result.status === 404) return; // the record comes first; its schema is checked below
      expect(result.status, `${method} ${path} -> ${said(result)}`).toBe(400);
      expect(said(result), `${method} ${path}`).toContain("bogusField");
    });
  });
});

describe("every record schema", () => {
  it("refuses an unknown field by name", () => {
    const schemas = Object.entries(validation).filter(([name]) => /(Create|Patch)Schema$/.test(name)) as Array<[string, z.ZodType]>;
    expect(schemas.length).toBeGreaterThan(20);
    for (const [name, schema] of schemas)
      expect(schema.safeParse({ bogusField: 1 }).error?.issues, name).toContainEqual(expect.objectContaining({ code: "unrecognized_keys", keys: ["bogusField"] }));
  });
});

describe("every route that reads", () => {
  it("refuses an unknown query parameter by name instead of answering as if it had filtered", async () => {
    let count = 0;
    for (const { path, load } of routes) {
      const { GET } = await load();
      if (typeof GET !== "function" || !path.startsWith("/api/v1/")) continue;
      // No workspace data, or a browser redirect.
      if (/\/(health|openapi\.json|sync\/status|api-tokens|oauth-clients|financial\/grants|stripe\/connect\/\w+|data)$/.test(path)) continue;
      const result = await call(GET as Handler, `${path.replace(/\[\w+\]/g, "missing")}?tag=x`, "GET");
      expect(result.status, `${path} -> ${said(result)}`).toBe(400);
      expect(said(result), path).toContain('tag');
      count++;
    }
    expect(count).toBeGreaterThan(25);
  });
});

describe("what still works", () => {
  it("previews with dry_run=true and performs with dry_run=false", async () => {
    const { clientId } = await seed();
    const { data: invoice } = await draft(clientId, [{ description: "Work", quantity: 1, rate: 100 }]);
    expect((await api.send(invoice.id, "?dry_run=true")).data).toMatchObject({ dryRun: true });
    expect((await api.getInvoice(invoice.id)).data.status).toBe("draft");
    expect((await api.send(invoice.id, "?dry_run=false")).status).toBe(200);
    expect((await api.getInvoice(invoice.id)).data.status).toBe("sent");
  });

  it("accepts every query parameter the API contract documents for a list", async () => {
    const { OPENAPI_V1 } = await import("../_lib/openapi-document");
    const doc = OPENAPI_V1 as unknown as { paths: Record<string, { get?: { parameters?: Array<{ $ref?: string; name?: string; in?: string }> } }>; components: { parameters: Record<string, { name: string; in: string }> } };
    const samples: Record<string, string> = { limit: "1", sort: "", date_from: "1", date_to: "2", control: "account", intent: "invoicing", since: "1" };
    for (const { path, load } of routes) {
      const documented = doc.paths[path.replace("/api/v1", "").replace(/\[(\w+)\]/g, "{$1}")]?.get?.parameters ?? [];
      const names = documented.map((p) => (p.$ref ? doc.components.parameters[p.$ref.split("/").at(-1)!] : p) as { name: string; in: string })
        .filter((p) => p.in === "query").map((p) => p.name);
      if (names.length === 0 || /financial|sync/.test(path)) continue;
      const { GET } = await load();
      const query = names.map((name) => `${name}=${encodeURIComponent(samples[name] ?? (name.startsWith("is") || /rchived/.test(name) ? "true" : "1"))}`).join("&");
      const result = await call(GET as Handler, `${path}?${query}`, "GET");
      expect(said(result), `${path}?${query}`).not.toMatch(/Unknown query/);
    }
  });

  it("hides archived projects when asked to, as documented", async () => {
    const { clientId, projectId } = await seed();
    await getServerProvider().updateProject(projectId, { archived: true });
    const { GET } = await import("../projects/route");
    const list = async (query: string) => ((await call(GET as unknown as Handler, `/api/v1/projects?clientId=${clientId}${query}`, "GET")).body as { data: unknown[] }).data.length;
    expect([await list(""), await list("&includeArchived=true"), await list("&includeArchived=false")]).toEqual([1, 1, 0]);
  });
});

describe("over MCP", () => {
  let client: Client;
  beforeEach(async () => {
    const server = createMcpServer(new TallyhandClient({ baseUrl: "http://localhost", token: TEST_TOKEN, fetcher: dispatchWorkspaceApi }));
    client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
  });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError === true, text: result.content[0].text };
  };

  it("does not send an invoice when the preview flag sits inside query, body or params", async () => {
    const { clientId } = await seed();
    const { data: invoice } = await draft(clientId, [{ description: "Work", quantity: 1, rate: 100 }]);
    const send = { operationId: "post_invoices_id_send", params: { id: invoice.id } };
    for (const misplaced of [{ query: { dryRun: true } }, { body: { dryRun: true } }, { body: { dry_run: true } }, { query: { preview: true } },
      { params: { id: invoice.id, dryRun: "true" } }, { query: { dry_run: true }, dryRun: false }]) {
      const result = await tool("request_workspace_manage", { ...send, ...misplaced });
      expect(result.isError, JSON.stringify(misplaced)).toBe(true);
      expect(result.text).toMatch(/nothing was (done|sent)/i);
      expect(result.text).toMatch(/own argument|dryRun argument/);
      expect((await api.getInvoice(invoice.id)).data.status, JSON.stringify(misplaced)).toBe("draft");
    }
    expect((await tool("request_workspace_manage", { ...send, dryRun: true })).text).toContain('"dryRun":true');
    expect((await api.getInvoice(invoice.id)).data.status).toBe("draft");
    // A body passed as a JSON string is the common agent mistake: refused by name, never parsed and guessed at.
    for (const operation of [send, { operationId: "post_dunning_run" }]) {
      const result = await tool("request_workspace_manage", { ...operation, body: JSON.stringify({ dryRun: true }) });
      expect([result.isError, result.text], operation.operationId).toEqual([true, expect.stringMatching(/pass body as an object, not a string/i)]);
    }
    expect((await api.getInvoice(invoice.id)).data.status).toBe("draft");
    // A reminder run reads its flag from the body too; there it must be a real boolean.
    for (const body of [{ dryRun: "true" }, { dryRun: 1 }]) {
      const run = await tool("request_workspace_manage", { operationId: "post_dunning_run", body: { ...body, invoiceIds: [invoice.id] } });
      expect([run.isError, run.text], JSON.stringify(body)).toEqual([true, expect.stringMatching(/Nothing was done.*true or false/)]);
    }
    expect((await tool("request_workspace_manage", { ...send, dryRun: false })).isError).toBe(false);
    expect((await api.getInvoice(invoice.id)).data.status).toBe("sent");
  });

  it("refuses an unknown argument by name on every tool", async () => {
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(90);
    for (const { name } of tools) {
      const result = await tool(name, { bogusField: 1 });
      expect(result.isError, name).toBe(true);
      expect(result.text, name).toContain("bogusField");
    }
  });

  it("refuses the edits that used to report success and change nothing", async () => {
    const { clientId, projectId } = await seed();
    const task = (await api.createTask({ projectId, name: "Work", startAt: T0, endAt: T0 + 60_000 })).data;
    const invoice = (await draft(clientId, [{ description: "Work", quantity: 1, rate: 100 }])).data;
    for (const [name, args, field] of [
      ["update_task", { id: task.id, name: "Renamed" }, "name"],
      ["update_task", { id: task.id, tags: ["x"] }, "tags"],
      ["update_client", { id: clientId, address: "1 Test St" }, "address"],
      ["update_client", { id: clientId, name: "X", dryRun: true }, "dryRun"],
      ["update_invoice", { id: invoice.id, lineItems: [{ description: "W", quantity: 1, rate: 1, markup: 20 }] }, "markup"],
      ["create_invoice_draft", { clientId, items: [{ description: "W", quantity: 1, rate: 1, markupPercent: 20 }] }, "markupPercent"],
      ["bulk_log_time", { items: [{ projectId, minutes: 5, date: "2026-09-21", title: "x" }] }, "title"],
      ["create_recurring_schedule", { clientId, name: "S", frequency: "weekly", endDate: "2027-01-01", lineItems: [{ description: "W", quantity: 1, rate: 1 }] }, "endDate"],
    ] as const) {
      const result = await tool(name, args as Record<string, unknown>);
      expect(result.isError, `${name} ${field}`).toBe(true);
      expect(result.text, name).toContain(field);
    }
    expect((await api.getTask(task.id)).data).toEqual(task);
  });
});

describe("workspace operations offered over MCP", () => {
  it("all lead to a real route", async () => {
    const { AGENT_OPERATIONS } = await import("@/server/agent-operations");
    const offered = AGENT_OPERATIONS.filter((o) => o.authentication === "workspace" && o.requiredScope.startsWith("tally:"));
    expect(offered.length).toBeGreaterThan(70);
    const missing: string[] = [];
    for (const { method, path } of offered) {
      const response = await dispatchWorkspaceApi(`http://localhost${path.replace(/\{\w+\}/g, "missing")}`, { method });
      if (response.status === 405 || (await response.text()).includes("Unsupported workspace API route")) missing.push(`${method} ${path}`);
    }
    expect(missing).toEqual([]);
  });

  it("says that a private invoice's PDF address needs the same credentials", async () => {
    const { clientId } = await seed();
    const { data: invoice } = await draft(clientId, [{ description: "Work", quantity: 1, rate: 1 }]);
    const server = new TallyhandClient({ baseUrl: "http://localhost", token: TEST_TOKEN, fetcher: dispatchWorkspaceApi });
    const pdf = await server.requestWorkspaceOperation({ method: "GET", path: `/api/v1/invoices/${invoice.id}/pdf` });
    expect(pdf).toMatchObject({ contentType: "application/pdf", downloadUrl: `http://localhost/api/v1/invoices/${invoice.id}/pdf`, requiresAuthorization: true });
  });
});
