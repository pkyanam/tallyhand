/** P02 review N3, N4: an agent follows each refusal to a step that works, through the real MCP tools and routes. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../../../../../cli/src/mcp.js";
import { TallyhandClient } from "../../../../../../cli/src/client.js";
import { dispatchWorkspaceApi } from "@/server/internal-api";
import { setupApiEnv, teardownApiEnv, TEST_TOKEN } from "../../_tests/helpers";
import { api, draft, HOUR, seed, seedTask, T0, taskLine } from "../../_tests/billing-fixture";
import type { Invoice } from "@/core/entities";

const origin = "https://tally.example";
let db: string;
let client: Client;
beforeEach(async () => {
  vi.stubEnv("APP_BASE_URL", origin);
  db = setupApiEnv();
  const server = createMcpServer(new TallyhandClient({ baseUrl: origin, token: TEST_TOKEN, fetcher: dispatchWorkspaceApi }));
  client = new Client({ name: "agent", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
});
afterEach(async () => { await client.close(); teardownApiEnv(db); vi.unstubAllEnvs(); });

async function call(name: string, args: object) {
  const r = await client.callTool({ name, arguments: { ...args } });
  const text = (r.content as { text: string }[])[0].text;
  if (!r.isError) return { data: JSON.parse(text) as Invoice, refusal: "" };
  return { data: undefined, refusal: text.startsWith("{") ? (JSON.parse(text) as { error: { message: string } }).error.message : text };
}
async function sentInvoice(minutes = 20) {
  const { clientId, projectId } = await seed(100);
  const task = await seedTask(projectId, minutes);
  const { data: invoice } = await draft(clientId, [taskLine(task.id, 0.3333)]);
  await api.send(invoice.id);
  return { clientId, projectId, task, invoice, id: invoice.id };
}
/** What every "revise" message must name. */
const STEP = /update_invoice.*status.*"draft"|status.*"draft".*update_invoice/;

describe("the revise path for agents", () => {
  it("update_invoice revises a sent invoice, and the correction can be sent", async () => {
    const { id, task } = await sentInvoice();
    expect((await call("update_invoice", { id, notes: "x" })).refusal).toMatch(STEP);
    const revised = await call("update_invoice", { id, status: "draft" });
    expect(revised.data).toMatchObject({ id, status: "draft" });
    expect((await api.getInvoice(id)).data.status).toBe("draft");

    const lineItems = [{ description: "Work", quantity: 1, rate: 100, sourceType: "task", sourceId: task.id }];
    expect((await call("update_invoice", { id, lineItems })).data).toMatchObject({ total: 100 });
    await call("send_invoice", { id });
    expect((await api.getInvoice(id)).data).toMatchObject({ status: "sent", total: 100 });
  });

  it("says no instead of reporting success for a status it cannot set", async () => {
    const { id } = await sentInvoice();
    expect((await call("update_invoice", { id, status: "paid" })).refusal).not.toBe("");
    expect((await call("update_invoice", { id, status: "draft", notes: "x" })).refusal).toMatch(STEP); // the step stands alone
    expect((await api.getInvoice(id)).data.status).toBe("sent");
    await api.paid(id);
    expect((await call("update_invoice", { id, status: "draft" })).refusal).toMatch(/paid and locked/);
  });

  it("corrects billed time: the refusal names the step and says the line must change too", async () => {
    const { id, task } = await sentInvoice();
    const patch = { endAt: T0 + HOUR };
    const refused = await api.patchTask(task.id, patch);
    expect(refused.error?.message).toMatch(STEP);
    expect(refused.error?.message).toMatch(/edit its line on the invoice/);
    await call("update_invoice", { id, status: "draft" });
    expect((await api.patchTask(task.id, patch)).status).toBe(200);
    expect((await api.getInvoice(id)).data.total).toBe(33.33); // why the message has to say so
  });

  it("keeps an expense line's markup when an agent replaces the lines", async () => {
    const { clientId } = await seed();
    const line = { description: "Flight", quantity: 1, rate: 100, markupPercent: 20, sourceType: "expense" };
    const { data: invoice } = await draft(clientId, [line]);
    expect((await call("update_invoice", { id: invoice.id, lineItems: [line] })).data).toMatchObject({ total: 120 });
  });
});
