/// <reference types="vite/client" />
/**
 * One workspace with online payments, on the storage the hosted service uses
 * (Convex, simulated) or the one self-hosters use (SQLite), driven through the
 * real run route, storage and payment store. Synthetic data only.
 *
 * Callers must mock the provider module, because the route resolves its own:
 *   vi.mock("@/server/provider", async (real) => ({ ...(await real<object>()), getServerProvider: () => current.provider }));
 */
import { existsSync, unlinkSync } from "node:fs";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { vi } from "vitest";
import schema from "../../../../../convex/schema";
import type { Invoice, Settings } from "@/core/entities";
import type { FinancialStore } from "@/core/financial/store";
import { settingsRevision } from "@/core/settings";
import type { PaymentAttempt } from "@/core/financial/types";
import { snapshotInvoice } from "@/core/financial/snapshot";
import type { SettingsPatch, StorageProvider } from "@/core/storage";
import { ConvexStorageProvider } from "@/lib/db/convex-provider";
import { createConvexFinancialStore } from "@/lib/financial/convex-store";
import { SqliteFinancialStore } from "@/lib/financial/sqlite-store";
import { makeSqliteProvider, tempDbPath } from "@/server/sqlite-provider";
import { POST as runRoute } from "../dunning/run/route";
import { GET as readSettingsRoute, PATCH as settingsRoute } from "../settings/route";
import { jsonBody, makeRequest, readJson, TEST_TOKEN } from "./helpers";

const modules = import.meta.glob("../../../../../convex/**/*.{ts,js}");
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
/** Every test starts here; invoices fall due later. */
export const START = Date.UTC(2027, 0, 1, 12);
export const DUE = Date.UTC(2027, 1, 1);
const SECRET = "synthetic-overdue-test-secret-1234567890";
const OWNER = "local";
const scope = { userId: OWNER, workspaceId: OWNER, provider: "stripe" as const, accountId: "acct", mode: "test" as const };
const owner = { kind: "owner" as const, id: OWNER };

export const current = {} as { provider: StorageProvider };

type Skip = { item: string; reason: string; message: string; reminderDay?: number; nextAt?: number };
export type RunBody = {
  dryRun: boolean; enabled: boolean; invoicesChecked: number; lateFees: Array<{ invoiceId: string; amount: number }>;
  reminders: Array<{ invoiceId: string; reminderDay: number; amountDue: number; body: string }>;
  lateFeeStatus: string; notice?: string;
  invoices: Array<{ invoiceId: string; invoiceNumber: string; remindersRecorded: number[]; lateFee: number; total: number; skipped: Skip[] }>;
};

export async function openWorkspace(kind: "convex" | "sqlite") {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  vi.stubEnv("TALLYHAND_API_TOKEN", TEST_TOKEN);
  vi.stubEnv("TALLY_CONVEX_SERVER_SECRET", SECRET);
  const idempotencyDb = tempDbPath("overdue-keys");
  vi.stubEnv("TALLYHAND_DB_PATH", idempotencyDb);
  let provider: StorageProvider, store: FinancialStore, cleanUp = () => {};
  let convex: ReturnType<typeof convexTest> | undefined;
  if (kind === "convex") {
    const t = (convex = convexTest(schema, modules));
    const client = {
      query: (path: string, args: object) => t.query(makeFunctionReference<"query">(path), { ...args, serverSecret: SECRET }),
      mutation: (path: string, args: object) => t.mutation(makeFunctionReference<"mutation">(path), { ...args, serverSecret: SECRET }),
    };
    provider = new ConvexStorageProvider(client, OWNER);
    store = createConvexFinancialStore(client, OWNER);
  } else {
    const path = tempDbPath("overdue");
    const sqlite = makeSqliteProvider(path), financial = new SqliteFinancialStore(path);
    provider = sqlite; store = financial;
    cleanUp = () => { financial.close(); (sqlite as unknown as { close(): void }).close(); for (const end of ["", "-wal", "-shm"]) if (existsSync(path + end)) unlinkSync(path + end); };
  }
  current.provider = provider;
  const client = await provider.createClient({ name: "Synthetic Co" });
  let n = 0;

  const w = {
    provider, store, convex,
    at: (ms: number) => { vi.setSystemTime(ms); },
    /** A save based on a fresh read, as a careful client makes it. */
    settings: async (patch: SettingsPatch) => provider.updateSettings({ ...patch, revision: await settingsRevision(await provider.getSettings()) }),
    /** Replace the stored settings as they are, the way an earlier version may have left them. */
    async storeSettings(data: Settings) {
      await provider.updateSettings({}); // make sure there is a record
      if (convex) await convex.run(async (ctx) => { const row = (await ctx.db.query("settings").first())!; await ctx.db.patch(row._id, { data }); });
      else (provider as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db.prepare("UPDATE settings SET data = ?").run(JSON.stringify(data));
    },
    /** Read settings through the API, as a script or agent does before writing them back. */
    async readSettings() {
      return ((await readJson(await readSettingsRoute(makeRequest("/api/v1/settings")))).body as { data: Settings }).data;
    },
    /** Restore the workspace from its own backup, through the real Convex functions. */
    async restore() {
      const args = { userId: "local", serverSecret: SECRET };
      const { bundle, revision } = await convex!.query(makeFunctionReference<"query">("backup:read"), args) as { bundle: object; revision: number };
      await convex!.mutation(makeFunctionReference<"mutation">("backup:replace"), { ...args, action: "import", confirmation: "REPLACE CLOUD DATA", expectedRevision: revision, bundle });
    },
    /** Save settings through the API and keep the whole reply. */
    async call2settings(patch: object) {
      const { status, body } = await readJson(await settingsRoute(makeRequest("/api/v1/settings", { method: "PATCH", body: jsonBody(patch) })));
      return { status, data: (body as { data?: Record<string, unknown> }).data, error: (body as { error?: { message: string } }).error };
    },
    /** Save settings through the API. */
    async patchSettings(patch: object, query = "") {
      // As a careful client: based on a fresh read, unless the test says which revision.
      const based = "revision" in patch ? patch : { ...patch, revision: await settingsRevision(await provider.getSettings()) };
      return w.rawPatchSettings(based, query);
    },
    /** Exactly this body: no revision unless it holds one. */
    async rawPatchSettings(patch: object, query = "") {
      const { status, body } = await readJson(await settingsRoute(makeRequest(`/api/v1/settings${query}`, { method: "PATCH", body: jsonBody(patch) })));
      const reply = body as { data?: { warnings?: string[] }; error?: { message: string } } | null;
      return { status, message: reply?.error?.message, warnings: reply?.data?.warnings };
    },
    /** Turn late fees on, the way the settings page does: every term, in one save. */
    fees: async (terms: object = {}) => provider.updateSettings({ revision: await settingsRevision(await provider.getSettings()), dunning: { lateFee:
      { enabled: true, type: "flat", amount: 25, graceDays: 5, recurring: "once", ...terms } } }),
    async sent(total = 100, extra: Partial<Invoice> = {}) {
      const invoice = await provider.createInvoice({ clientId: client.id, invoiceNumber: `SYN-${++n}`, issueDate: START, dueDate: DUE, status: "draft",
        lineItems: [{ id: "li", description: "Work", quantity: 1, rate: total, amount: total, sourceType: "manual" }], subtotal: total, total, ...extra });
      await provider.markInvoiceSent(invoice);
      return invoice.id;
    },
    invoice: async (id: string) => (await provider.getInvoice(id))!,
    /** `body` as an object is sent as JSON; as a string it is sent exactly as written. */
    async call(body: object | string = {}, query = "", headers?: Record<string, string>) {
      const { status, body: reply } = await readJson(await runRoute(makeRequest(`/api/v1/dunning/run${query}`,
        { method: "POST", body: typeof body === "string" ? body : jsonBody(body), headers })));
      return { status, data: (reply as { data?: RunBody } | null)?.data as RunBody, error: (reply as { error?: { message: string } } | null)?.error };
    },
    async run(body: object = {}) {
      const reply = await w.call(body);
      if (reply.status !== 200) throw new Error(`run failed: ${reply.status} ${reply.error?.message}`);
      return reply.data;
    },
    preview: async (body: object = {}) => (await w.call(body, "?dry_run=true")).data,
    /** The client presses Pay: an intent is prepared, and no checkout page exists yet. */
    async prepare(id: string) {
      const now = Date.now();
      return (await store.prepareAttempt({ scope, invoice: snapshotInvoice(await w.invoice(id)), operationId: `op-${++n}`, requestFingerprint: "r", actor: owner, now })).attempt;
    },
    /** ...and the payment provider's checkout page opens. */
    async checkout(id: string) {
      const attempt = await w.prepare(id), now = Date.now(), lease = { token: "t", expiresAt: now + 1000 };
      if (attempt.state !== "prepared") return attempt;
      const claim = { scope, id: attempt.id, now, lease, dispatchActor: owner };
      await store.claimAttemptDispatch(claim);
      return store.recordAttemptDispatch({ ...claim, result: { state: "pending", checkoutSessionId: `cs-${attempt.id}`, checkoutUrl: "https://checkout.test" } });
    },
    async pay(attempt: PaymentAttempt) {
      const now = Date.now();
      const { event } = await store.receiveProviderEvent({ scope, providerEventId: `evt-${++n}`, type: "paid", payload: "{}", receivedAt: now });
      return store.applyPaymentOutcome({ scope, attemptId: attempt.id, providerPaymentId: `pi-${attempt.id}`, money: attempt.invoice.money, confirmedAt: now, source: { kind: "event", eventId: event.id } });
    },
    expire: (attempt: PaymentAttempt) => store.reconcileAttempt({ scope, id: attempt.id, now: Date.now(),
      result: { state: "failed", failure: "Stripe checkout expired unpaid", checkoutSessionId: attempt.checkoutSessionId! } }),
    close() { cleanUp(); if (existsSync(idempotencyDb)) unlinkSync(idempotencyDb); vi.useRealTimers(); vi.unstubAllEnvs(); },
  };
  return w;
}
export type Workspace = Awaited<ReturnType<typeof openWorkspace>>;
