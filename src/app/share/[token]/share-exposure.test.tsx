/**
 * What a stranger holding a share link can see.
 *
 * Walks every share link type through every public surface (JSON endpoints and
 * the props the page hands to client components, which Next.js writes into the
 * page source) with records whose private fields all carry a sentinel value.
 * Fixtures are `Required<…>`, so a new optional field on a record must be added
 * here, and is then checked automatically.
 */
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as resolveRoute } from "@/app/api/share/resolve/[token]/route";
import { POST as approveRoute } from "@/app/api/share/approve/route";
import { POST as payRoute } from "@/app/api/share/pay/route";
import { POST as statusRoute } from "@/app/api/share/payment-status/route";
import { DEFAULT_SETTINGS, type Client, type Invoice, type InvoiceLineItem, type Project, type Settings, type Task } from "@/core/entities";
import type { RateCard } from "@/core/rate-cards";
import { signShareToken, type ShareLinkType } from "@/core/share";
import type { ShareLinkRow } from "@/lib/db/hosted-types";
import { resetRateLimitsForTests } from "@/lib/share/rate-limit";
import { SHARE_TYPES } from "@/lib/share/service";
import { onSharePaymentRequested, resetSharePaymentHandlerForTests } from "@/lib/share/payment-slot";
import SharePage from "./page";

const mocks = vi.hoisted(() => ({ deps: undefined as unknown, timeline: undefined as unknown }));
vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("@/lib/share/server-deps", () => ({
  getShareDeps: () => {
    if (mocks.deps instanceof Error) throw mocks.deps;
    return mocks.deps;
  },
}));
vi.mock("@/server/financial-store", () => ({
  getFinancialStore: async () => ({ getInvoiceTimeline: async () => mocks.timeline }),
}));

const SECRET = "s".repeat(40);
const WEEK = Date.UTC(2026, 11, 14);
const HOUR = 3_600_000;
const OWNER = "PRIVATE-owner-user-id";

const client: Required<Client> = {
  id: "PRIVATE-client-id",
  name: "Acme Co",
  email: "PRIVATE-client-email@example.test",
  address: "PRIVATE client address",
  defaultRate: 987.65,
  notes: "PRIVATE client notes: slow payer",
  archived: false,
  createdAt: 1,
  updatedAt: 2,
};
const project: Required<Project> = {
  id: "PRIVATE-project-id",
  clientId: client.id,
  name: "PRIVATE internal project name",
  rateOverride: 123.45,
  archived: false,
  createdAt: 1,
  updatedAt: 2,
};
const task = (over: Partial<Task>): Required<Task> => ({
  id: "PRIVATE-task-id",
  projectId: project.id,
  name: "Design review",
  startAt: WEEK + 26 * HOUR,
  endAt: WEEK + 28 * HOUR,
  durationMinutes: 120,
  notes: "PRIVATE time entry notes",
  tags: ["PRIVATE-tag"],
  isBilled: false,
  invoiceId: "PRIVATE-linked-invoice",
  createdAt: 1,
  updatedAt: 2,
  ...over,
});
const line: Required<InvoiceLineItem> = {
  id: "PRIVATE-line-id",
  description: "Design work",
  quantity: 2,
  rate: 100,
  amount: 200,
  markupPercent: 17.5,
  sourceType: "task",
  sourceId: "PRIVATE-source-task",
  taxRate: 10,
  taxLabel: "Reduced VAT",
};
const invoice: Required<Invoice> = {
  id: "PRIVATE-invoice-id",
  clientId: client.id,
  invoiceNumber: "INV-7",
  issueDate: Date.UTC(2026, 11, 1),
  dueDate: Date.UTC(2026, 11, 15),
  status: "sent",
  manualPaymentAssertion: { source: "manual", recordedAt: 1, actorId: "PRIVATE-actor", total: 1, currency: "EUR" },
  lineItems: [line],
  subtotal: 200,
  total: 220,
  notes: "Thanks for your business",
  publicToken: "PRIVATE-public-token",
  cloudLinkEnabled: true,
  reminderLog: [{ reminderDay: 41, sentAt: 1_111_111 }],
  lateFeeApplications: [{ appliedAt: 2_222_222, amount: 55.55 }],
  overdueNotifiedAt: 3_333_333,
  currency: "EUR",
  taxRegion: "EU",
  sellerTaxId: "SELLER-VAT-1",
  sellerTaxIdLabel: "VAT ID",
  buyerTaxId: "PRIVATE-buyer-tax",
  sellerEmailVisible: true,
  buyerEmailVisible: true,
  serviceStart: 1,
  serviceEnd: 2,
  invoiceType: "Invoice",
  paymentMethod: "PRIVATE payment method",
  paymentUrl: "https://PRIVATE.example.test/pay",
  bankAccount: "PRIVATE-IBAN",
  swiftBic: "PRIVATE-SWIFT",
  qrEnabled: true,
  qrPayload: "PRIVATE-qr",
  qrDescription: "PRIVATE-qr-text",
  amountInWords: true,
  template: "default",
  createdAt: 4_444_444,
  updatedAt: 5_555_555,
};
const rateCard: Required<RateCard> = {
  id: "PRIVATE-card", clientId: client.id, projectId: project.id, name: "PRIVATE card", defaultRate: 555.5,
  lines: [{ id: "PRIVATE-card-line", label: "PRIVATE label", rate: 666.5 }], effectiveFrom: 0, effectiveTo: WEEK * 2, archived: false, createdAt: 1, updatedAt: 2,
};
const settings: Settings = {
  ...DEFAULT_SETTINGS,
  business: {
    name: "Studio Example",
    ownerName: "Sam Seller",
    email: "billing@studio.test",
    billingEmails: [],
    address: "1 Printed Street",
    taxId: "PRIVATE-default-tax-id",
    paymentInstructions: "PRIVATE payment instructions",
  },
  invoice: { ...DEFAULT_SETTINGS.invoice, defaultCurrency: "EUR", numberPrefix: "PRIVATE-prefix", nextNumber: 909_090, footerText: "PRIVATE footer" },
  expenseCategories: ["PRIVATE-category"],
  analytics: { weeklyBillableTargetHours: 37.25, monthlyRevenueTarget: 54_321 },
  pluginSettings: { "stripe-payments": { key: "PRIVATE-plugin-setting" } },
};
const estimateSnapshot = {
  title: "Website rebuild",
  clientName: "Acme Co",
  validUntil: Date.UTC(2027, 0, 1),
  notes: "Valid for 30 days",
  total: 500,
  lineItems: [{ description: "Build", quantity: 5, rate: 100, amount: 500, sourceId: "PRIVATE-estimate-source", cost: { internal: "PRIVATE-cost" } }],
  userId: OWNER,
  settings,
  client,
};

/** Keys that must not appear at any depth, whatever their value. */
const FORBIDDEN_KEYS = [
  "settings", "userId", "ownerId", "publicToken", "reminderLog", "lateFeeApplications", "overdueNotifiedAt",
  "defaultRate", "rateOverride", "markupPercent", "manualPaymentAssertion", "pluginSettings", "target", "link",
  "endAt", "startAt", "tags", "sourceId", "clientId", "projectId",
];
/** Private values that have no sentinel text because they are numbers. */
const FORBIDDEN_NUMBERS = [987.65, 123.45, 555.5, 666.5, 17.5, 1_111_111, 2_222_222, 3_333_333, 4_444_444, 5_555_555, 55.55, 909_090, 37.25, 54_321];

function expectNothingPrivate(payload: unknown, where: string) {
  const serialized = JSON.stringify(payload) ?? "";
  expect(serialized, where).not.toMatch(/PRIVATE/i);
  const visit = (value: unknown, path: string) => {
    if (typeof value === "number") expect(FORBIDDEN_NUMBERS, path).not.toContain(value);
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      expect(FORBIDDEN_KEYS, `${path}.${key}`).not.toContain(key);
      visit(child, `${path}.${key}`);
    }
  };
  visit(JSON.parse(serialized || "null"), where);
}

/** Props of every component in a server-rendered tree: what reaches the browser. */
function componentProps(node: ReactNode): unknown[] {
  if (Array.isArray(node)) return node.flatMap(componentProps);
  if (!isValidElement(node)) return [];
  const props = node.props as Record<string, unknown>;
  return [...(typeof node.type === "string" ? [] : [props]), ...componentProps(props.children as ReactNode)];
}

const targets: Record<ShareLinkType, unknown> = {
  invoice: { invoiceId: invoice.id },
  timesheet: { clientId: client.id, weekStartMs: WEEK },
  estimate: { snapshot: estimateSnapshot },
};
let tasks: Task[];
let approvals: Array<Record<string, unknown>>;

/** A live link of `type`, stored the way the hosted providers store it. */
function share(type: ShareLinkType, target: unknown = targets[type]): string {
  const row: ShareLinkRow = { id: "PRIVATE-link-id", userId: OWNER, type, target, expiresAt: Date.now() + 60_000, revokedAt: null, createdAt: 1 };
  const owner = {
    getShareLinkById: async () => row,
    getInvoice: async () => invoice,
    getClient: async () => client,
    getSettings: async () => settings,
    listProjectsByClient: async () => [project],
    listTasks: async () => tasks,
    listInvoices: async () => [invoice],
    listRateCards: async () => [rateCard],
    listTimesheetApprovalsByLink: async () => approvals,
    recordTimesheetApproval: async (input: Record<string, unknown>) => ({ id: "PRIVATE-approval-id", userId: OWNER, approvedAt: 5, ...input }),
  };
  mocks.deps = { ownerProvider: owner, providerForUser: () => owner, shareSecret: SECRET, baseUrl: "https://example.test" };
  return signShareToken({ v: 1, lid: row.id, typ: type, exp: row.expiresAt }, SECRET);
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost/api/share/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
const resolve = (token: string) => resolveRoute(new Request("http://localhost/"), { params: Promise.resolve({ token }) });
/** The token is the visitor's own capability, so it is the one expected secret in the page. */
async function page(token: string) {
  const tree = await SharePage({ params: Promise.resolve({ token }) });
  const props = componentProps(tree).map((p) => ({ ...(p as object), token: undefined }));
  return { props, html: renderToStaticMarkup(tree).split(token).join("") };
}

beforeEach(() => {
  resetRateLimitsForTests();
  tasks = [
    task({}),
    task({ id: "PRIVATE-running", name: "PRIVATE running timer", startAt: WEEK + 30 * HOUR, endAt: 0, durationMinutes: 0 }),
    task({ name: "PRIVATE other week", startAt: WEEK + 200 * HOUR, endAt: WEEK + 201 * HOUR }),
    task({ name: "PRIVATE other client", projectId: "PRIVATE-elsewhere" }),
  ];
  approvals = [];
  mocks.timeline = {
    payments: [{ id: "pay_1", money: { currency: "EUR", minorUnits: 22000 }, confirmedAt: 9, providerPaymentId: "PRIVATE-pi", scope: { userId: OWNER } }],
    attempts: [{ id: "att_1", state: "pending", checkoutUrl: "https://PRIVATE" }],
    refunds: [{ id: "ref_1", paymentId: "pay_1", state: "pending", money: { currency: "EUR", minorUnits: 100 }, providerRefundId: "PRIVATE-re" }],
  };
});
afterEach(() => { resetSharePaymentHandlerForTests(); vi.restoreAllMocks(); });

describe.each(SHARE_TYPES)("%s share link", (type) => {
  it("returns no private field from the JSON endpoint", async () => {
    const response = await resolve(share(type));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body[type]).toBeTruthy();
    expectNothingPrivate(body, `resolve(${type})`);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("writes no private field into the page", async () => {
    const { props, html } = await page(share(type));
    expect(props.length).toBeGreaterThan(0);
    expectNothingPrivate(props, `page(${type})`);
    expect(html).not.toMatch(/PRIVATE/i);
  });
});

it("keeps stored invoice snapshots to the same fields", async () => {
  const snapshot = { invoice: { ...invoice, settings, userId: OWNER }, client };
  const token = share("invoice", { invoiceId: invoice.id, snapshot });
  const body = await (await resolve(token)).json();
  expect(body.invoice.invoiceNumber).toBe("INV-7");
  expect(body.invoice.client).toEqual({ name: "Acme Co" });
  expectNothingPrivate(body, "snapshot");
  expectNothingPrivate((await page(token)).props, "snapshot page");
});

it("drops unexpected values hidden in a snapshot's display fields", async () => {
  const nested = { secret: "PRIVATE nested" };
  const body = await (await resolve(share("estimate", { snapshot: { title: nested, notes: nested, total: nested, lineItems: [{ description: nested }, nested, null] } }))).json();
  expectNothingPrivate(body, "nested snapshot");
});

describe("legitimate content", () => {
  it("shows the invoice as printed, with seller, lines, tax and total", async () => {
    const token = share("invoice");
    const body = await (await resolve(token)).json();
    // The complete public contract: adding a field here must be a decision.
    expect(body).toEqual({
      type: "invoice",
      expiresAt: expect.any(Number),
      invoice: {
        invoiceNumber: "INV-7", documentType: "Invoice", status: "sent", issueDate: invoice.issueDate, dueDate: invoice.dueDate, currency: "EUR",
        lineItems: [{ description: "Design work", quantity: 2, rate: 100, amount: 200, taxRate: 10 }],
        subtotal: 200, taxes: [{ label: "Reduced VAT", amount: 20 }], total: 220, notes: "Thanks for your business",
        seller: { name: "Studio Example", ownerName: "Sam Seller", address: "1 Printed Street", email: "billing@studio.test", taxId: "SELLER-VAT-1", taxIdLabel: "VAT ID" },
        client: { name: "Acme Co" },
      },
    });
    const { html } = await page(token);
    for (const visible of ["Studio Example", "Sam Seller", "1 Printed Street", "billing@studio.test", "VAT ID: SELLER-VAT-1", "INV-7", "Acme Co", "Design work", "Subtotal", "€200.00", "Reduced VAT", "€20.00", "€220.00", "Thanks for your business", "Download PDF", "Pay this invoice"])
      expect(html, visible).toContain(visible);
  });

  it("hides the seller email when the invoice does not print it", async () => {
    const snapshot = invoice.sellerEmailVisible;
    invoice.sellerEmailVisible = false;
    try {
      expect(JSON.stringify(await (await resolve(share("invoice"))).json())).not.toContain("billing@studio.test");
    } finally { invoice.sellerEmailVisible = snapshot; }
  });

  it("shows only finished entries of the shared week on a timesheet", async () => {
    const token = share("timesheet");
    expect(await (await resolve(token)).json()).toEqual({
      type: "timesheet",
      expiresAt: expect.any(Number),
      timesheet: {
        client: { name: "Acme Co" }, weekStartMs: WEEK, currency: "EUR",
        // Midday of the entry's day: the start time itself is not published.
        tasks: [{ name: "Design review", date: WEEK + 36 * HOUR, durationMinutes: 120 }],
        totals: { minutes: 120, amount: 246.9 }, approved: false,
      },
    });
    const { html } = await page(token);
    for (const visible of ["Acme Co", "Design review", "2.00h", "€246.90", "Approve hours"]) expect(html, visible).toContain(visible);
  });

  it("shows the estimate as sent", async () => {
    const token = share("estimate");
    expect(await (await resolve(token)).json()).toEqual({
      type: "estimate",
      expiresAt: expect.any(Number),
      estimate: { title: "Website rebuild", clientName: "Acme Co", validUntil: estimateSnapshot.validUntil, notes: "Valid for 30 days", total: 500, lineItems: [{ description: "Build", quantity: 5, rate: 100, amount: 500 }] },
    });
    const { html } = await page(token);
    for (const visible of ["Website rebuild", "Acme Co", "Build", "$500.00", "Valid for 30 days"]) expect(html, visible).toContain(visible);
  });
});

describe("public actions", () => {
  it("answers an approval without naming the owner or record ids", async () => {
    const response = await approveRoute(post("approve", { token: share("timesheet"), approverName: "Jo", note: "OK" }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ approval: { weekStartMs: WEEK, approvedAt: 5, approverName: "Jo", note: "OK" } });
  });

  it("answers payment and payment-status requests without private fields", async () => {
    const seen: unknown[] = [];
    onSharePaymentRequested((req) => { seen.push(req); return { checkoutUrl: "https://checkout.example.test/session" }; });
    const token = share("invoice");
    const paid = await payRoute(post("pay", { token }, { "Idempotency-Key": "op-1" }));
    expect(await paid.json()).toEqual({ handled: true, checkoutUrl: "https://checkout.example.test/session" });
    // Trusted code behind the endpoint still gets the owner and payer identity.
    expect(seen).toEqual([expect.objectContaining({ ownerId: OWNER, amountCents: 22000, currency: "EUR", customerEmail: client.email })]);
    const status = await (await statusRoute(post("payment-status", { token }))).json();
    expect(status.receipts).toHaveLength(1);
    // This endpoint has always echoed the invoice id of the visitor's own link.
    expectNothingPrivate({ ...status, invoiceId: undefined }, "payment-status");
  });

  it("never shows a visitor the text of an internal failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const token = share("invoice");
    mocks.deps = new Error('connect ECONNREFUSED PRIVATE-db-host relation "builtin_users" does not exist');
    onSharePaymentRequested(() => ({}));
    for (const response of [
      await resolve(token),
      await approveRoute(post("approve", { token })),
      await payRoute(post("pay", { token }, { "Idempotency-Key": "op-1" })),
      await statusRoute(post("payment-status", { token })),
    ]) {
      expect(response.status).toBeGreaterThanOrEqual(500);
      expect(await response.text()).not.toMatch(/PRIVATE|ECONNREFUSED|builtin_users/);
    }
    expect(renderToStaticMarkup(await SharePage({ params: Promise.resolve({ token }) }))).not.toMatch(/PRIVATE|ECONNREFUSED|builtin_users/);
  });

  it("still explains invalid and revoked links", async () => {
    const token = share("invoice");
    const invalid = await resolve("th1.bad.token");
    expect(invalid.status).toBe(404);
    expect(await invalid.json()).toEqual({ error: "Invalid or expired share link" });
    const deps = mocks.deps as { ownerProvider: { getShareLinkById: () => Promise<ShareLinkRow> } };
    const row = await deps.ownerProvider.getShareLinkById();
    row.revokedAt = 1;
    const revoked = await resolve(token);
    expect(revoked.status).toBe(410);
    expect(await revoked.json()).toEqual({ error: "Share link revoked" });
  });
});
