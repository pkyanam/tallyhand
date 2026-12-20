/** P02 review N5, N9, N10: what agents are told matches what the server does. */
import { expect, it } from "vitest";
import { AGENT_SKILLS } from "../src/agent-skills.generated.js";
import { GUIDE } from "../src/guide.js";
import { inspectMcpCatalog } from "../src/mcp-catalog.js";

const describeTool = async (name: string) => (await inspectMcpCatalog(name)).tools[0].description!;

it("tells agents that sending publishes a link, emails no one, and needs approval", async () => {
  const send = await describeTool("send_invoice");
  expect(send).toMatch(/public link/);
  expect(send).toMatch(/Emails no one/);
  expect(send).not.toMatch(/point of no return|client has reviewed/);
  expect(await describeTool("create_invoice_draft")).toMatch(/no public link/);
});

it("describes revising, deleting and paying as they work", async () => {
  expect(await describeTool("update_invoice")).toMatch(/status=draft alone revises a sent invoice/);
  const remove = await describeTool("delete_invoice");
  expect(remove).toMatch(/revise/i);
  expect(remove).not.toMatch(/money trail/);
  expect(await describeTool("mark_invoice_paid")).toMatch(/cannot be undone/);
});

it("gives the same rules in the billing skill and the guide", () => {
  const skill = AGENT_SKILLS.find((s) => s.frontmatter.name === "bill-client")!.text;
  expect(skill).not.toMatch(/drafts create a live|ask to enable cloudLinkEnabled/);
  expect(skill).toMatch(/A draft has no public link/);
  expect(skill).toMatch(/send_invoice creates/);
  expect(skill).toMatch(/update_invoice with only status draft/);
  expect(skill).toMatch(/does not follow/);
  expect(GUIDE).toMatch(/revoked/);
  expect(GUIDE).toMatch(/update_invoice/);
});
