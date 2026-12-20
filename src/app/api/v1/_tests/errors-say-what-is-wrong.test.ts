/** A refusal tells an agent which field is wrong and why, in the message itself, over REST and MCP. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../../../../cli/src/mcp.js";
import { TallyhandClient } from "../../../../../cli/src/client.js";
import { dispatchWorkspaceApi } from "@/server/internal-api";
import { setupApiEnv, teardownApiEnv, TEST_TOKEN } from "./helpers";
import { api, draft, seed, T0 } from "./billing-fixture";

let db: string; let client: Client;
beforeAll(() => { db = setupApiEnv(); vi.stubEnv("APP_BASE_URL", "http://localhost"); });
afterAll(() => { teardownApiEnv(db); vi.unstubAllEnvs(); });
beforeEach(async () => {
  const server = createMcpServer(new TallyhandClient({ baseUrl: "http://localhost", token: TEST_TOKEN, fetcher: dispatchWorkspaceApi }));
  client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
});
const tool = async (name: string, args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args }) as {
    isError?: boolean; content: Array<{ text: string }>; structuredContent?: { data?: { error?: { code: string; message: string; details?: unknown } } } };
  return { isError: result.isError === true, text: result.content[0].text, error: result.structuredContent?.data?.error };
};

describe("validation failures", () => {
  it("name the missing field in the REST message", async () => {
    const { clientId } = await seed();
    const result = await api.createInvoice({ clientId, lineItems: [{ quantity: 1, rate: -1 }] });
    expect(result.status).toBe(400);
    expect(result.error!.message).toMatch(/^Invalid invoice: issueDate: a date is required/);
    expect(result.error!.message).toMatch(/lineItems\.0\.description: is required/);
    expect(result.error!.message).toMatch(/lineItems\.0\.rate: /);
  });

  it("name the item and field in a bulk request", async () => {
    const { projectId } = await seed();
    const ok = { projectId, name: "Work", startAt: T0, endAt: T0 + 60_000 };
    const result = await tool("request_workspace_write", { operationId: "post_tasks_bulk", body: { items: [ok, { ...ok, startAt: "soon" }, { ...ok, projectId: "nope" }] } });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("items[1].startAt: Invalid date: soon");
  });

  it("reach an agent through the workspace tools with code and details", async () => {
    const { clientId } = await seed();
    const result = await tool("request_workspace_write", { operationId: "post_invoices", body: { clientId, lineItems: [] } });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("issueDate");
    expect(result.error).toMatchObject({ code: "bad_request", details: [{ field: "issueDate" }] });
  });

  it("are readable when a tool validates its own input", async () => {
    const result = await tool("setup_workspace", { settings: { invoice: { nextNumber: "x" }, nope: 1 } });
    expect(result.isError).toBe(true);
    expect(result.error!.message).toMatch(/invoice\.nextNumber: .*number/);
    expect(result.error!.message).toMatch(/nope/);
    expect(result.error!.message).not.toContain("\n");
  });

  it("keep the details of a refused change", async () => {
    const { clientId } = await seed();
    const { data: invoice } = await draft(clientId, [{ description: "Work", quantity: 1, rate: 1 }]);
    await api.send(invoice.id);
    const result = await tool("request_workspace_write", { operationId: "patch_invoices_id", params: { id: invoice.id }, body: { notes: "x" } });
    expect(result.error).toMatchObject({ code: "conflict", message: expect.stringContaining("has been sent and is locked"), details: { id: invoice.id } });
  });
});

describe("a preview of something that has none", () => {
  it("says so, and does nothing", async () => {
    const before = (await tool("list_clients", {})).text;
    const result = await tool("request_workspace_write", { operationId: "post_clients", body: { name: "Preview Co" }, dryRun: true });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/post_clients has no preview/);
    expect(result.text).toMatch(/nothing was sent/i);
    expect((await tool("list_clients", {})).text).toBe(before);
    expect((await tool("request_workspace_write", { operationId: "post_clients", body: { name: "Real Co" }, dryRun: false })).isError).toBe(false);
  });
});
