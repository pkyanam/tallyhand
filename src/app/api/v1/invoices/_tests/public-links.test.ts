/// <reference types="vite/client" />
/** P02 item 4 — a public link appears when an invoice is sent, not when it is created. Runs the routes on Convex. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import schema from "../../../../../../convex/schema";
import { ConvexStorageProvider } from "@/lib/db/convex-provider";
import { getServerProvider } from "@/server/provider";
import { getShareDeps } from "@/lib/share/server-deps";
import { runSchedule } from "@/server/scheduler";
vi.mock("../../_lib/sync-auth", () => ({ requireApiOrSession: vi.fn(async () => null) }));
vi.mock("@/server/auth", async (original) => ({ ...(await original<object>()), requireApiToken: vi.fn(async () => null) }));
vi.mock("../../_lib/idempotency", () => ({ withIdempotency: (_req: Request, fn: () => Promise<Response>) => fn() }));
vi.mock("@/lib/share/server-deps", () => ({ getShareDeps: vi.fn() }));
vi.mock("@/server/provider", async (original) => ({ ...(await original<object>()), getServerProvider: vi.fn() }));
import { POST as shareRoute } from "../[id]/share/route";
import { POST as shareLinks } from "../../share-links/route";
import { GET as readInvoice } from "../[id]/route";
import { makeRequest } from "../../_tests/helpers";
import { api, draft, seed, seedTask, T0, taskLine } from "../../_tests/billing-fixture";

const modules = import.meta.glob("../../../../../../convex/**/*.{ts,js}");
let provider: ConvexStorageProvider;
type Shared = { shareUrl: string | null; pdfUrl: string | null; publicToken?: string };
const links = async () => (await provider.listShareLinks()).filter((l) => l.revokedAt == null);

beforeEach(() => {
  const serverSecret = "test-convex-server-secret-123456789012345";
  vi.stubEnv("TALLY_CONVEX_SERVER_SECRET", serverSecret);
  const owner = convexTest(schema, modules).withIdentity({ subject: "owner" });
  provider = new ConvexStorageProvider({
    query: (path, args) => owner.query(makeFunctionReference<"query">(path), { ...args, serverSecret }),
    mutation: (path, args) => owner.mutation(makeFunctionReference<"mutation">(path), { ...args, serverSecret }),
  }, "owner");
  vi.mocked(getServerProvider).mockReturnValue(provider);
  vi.mocked(getShareDeps).mockReturnValue({ ownerProvider: provider, providerForUser: () => provider,
    shareSecret: "test-share-secret-12345678901234567890", baseUrl: "https://example.test" });
});
afterEach(() => vi.unstubAllEnvs());

describe("public links", () => {
  it("creates none for a new draft, even from an older client that asks by default", async () => {
    const { clientId } = await seed();
    for (const extra of [{}, { cloudLinkEnabled: true }]) {
      const { status, data } = await draft(clientId, [], extra);
      expect(status).toBe(201);
      expect(data).toMatchObject({ shareUrl: null, pdfUrl: null });
      expect(data.publicToken).toBeUndefined();
    }
    expect(await links()).toEqual([]);
  });

  it("creates one when the invoice is sent, and the same one if send is repeated", async () => {
    const { clientId, projectId } = await seed();
    const { data: inv } = await draft(clientId, [taskLine((await seedTask(projectId)).id)]);
    const sent = (await api.send(inv.id)).data as unknown as Shared;
    expect(sent.shareUrl).toMatch(/^https:\/\/example.test\/share\//);
    expect(sent.pdfUrl).toBe(`${sent.shareUrl}/pdf`);
    expect(sent.publicToken).toBeTruthy();
    expect(((await api.send(inv.id)).data as unknown as Shared).shareUrl).toBe(sent.shareUrl);
    expect(await links()).toHaveLength(1);
  });

  it("creates none for an invoice kept private, and none in a dry run", async () => {
    const { clientId } = await seed();
    const { data: inv } = await draft(clientId, [], { cloudLinkEnabled: false });
    expect((await api.send(inv.id)).data).toMatchObject({ status: "sent", shareUrl: null });
    const { data: other } = await draft(clientId, []);
    await api.send(other.id, "?dry_run=true");
    expect(await links()).toEqual([]);
  });

  it("creates none for a recurring draft until that draft is sent", async () => {
    const { clientId, projectId } = await seed();
    await seedTask(projectId);
    const { data: s } = await api.createSchedule({ clientId, name: "Sweep", mode: "unbilled", frequency: "monthly", interval: 1, startDate: T0 });
    const { invoiceId } = await runSchedule(provider, (await provider.getRecurringSchedule(s.id))!);
    expect((await provider.getInvoice(invoiceId!))!.publicToken).toBeUndefined();
    expect(await links()).toEqual([]);
    await api.send(invoiceId!);
    expect(await links()).toHaveLength(1);
  });

  it("still lets the owner share a draft on purpose", async () => {
    const { clientId } = await seed();
    const { data: inv } = await draft(clientId, []);
    const shared = (await api.patchInvoice(inv.id, { cloudLinkEnabled: true })).data as unknown as Shared;
    expect(shared.shareUrl).toMatch(/^https:/);
  });

  it("never changes an invoice's status, whichever way the link is made (field report F3)", async () => {
    const { clientId, projectId } = await seed();
    const task = await seedTask(projectId);
    const { data: inv } = await draft(clientId, [taskLine(task.id)]);
    const at = { params: { id: inv.id } };
    const post = (body: object) => makeRequest("/api/v1/x", { method: "POST", body: JSON.stringify(body) });
    const ways: [string, () => Promise<{ status: number }>][] = [
      ["create_share_link", () => shareLinks(post({ type: "invoice", target: { invoiceId: inv.id }, confirmPublicSharing: true }))],
      ["share panel on", () => shareRoute(post({ enabled: true }), at)],
      ["share panel off", () => shareRoute(post({ enabled: false }), at)],
      ["share panel on again", () => shareRoute(post({ enabled: true }), at)],
      ["update_invoice", () => api.patchInvoice(inv.id, { cloudLinkEnabled: true })],
      ["update_invoice off", () => api.patchInvoice(inv.id, { cloudLinkEnabled: false })],
      ["reading it", () => readInvoice(makeRequest("/api/v1/x"), at)],
    ];
    for (const [name, share] of ways) {
      expect([200, 201], name).toContain((await share()).status);
      expect((await provider.getInvoice(inv.id))!.status, name).toBe("draft");
      expect((await provider.getTask(task.id))!.isBilled, name).toBe(false);
    }
    await api.patchInvoice(inv.id, { cloudLinkEnabled: true });
    expect((await api.send(inv.id)).data.status).toBe("sent"); // only this does
  });
});
