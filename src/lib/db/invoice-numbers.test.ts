// @vitest-environment jsdom
/** Automatic invoice numbers never land on a used one, and a refused invoice uses none up — on every backend. */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDraftInvoice } from "@/core/billing-workflows";
import type { StorageProvider } from "@/core/storage";
import { RestStorageProvider } from "@/lib/data/rest-storage-provider";
import { createInvoiceDraft } from "@/lib/invoice-helpers";
import { BACKENDS } from "./every-backend";
import { setStorageProvider, getStorageProvider } from "./repos";

const base = { clientId: "c", issueDate: 1, dueDate: 2, status: "draft" as const, lineItems: [], subtotal: 0, total: 0 };
const next = async (provider: StorageProvider) => (await provider.getSettings()).invoice.nextNumber;

describe.each(BACKENDS)("invoice numbers on %s", (name, open) => {
  const withUsed = async (...numbers: string[]) => {
    const provider = await open();
    await provider.updateSettings({ invoice: { nextNumber: 1005 } });
    for (const invoiceNumber of numbers) await createDraftInvoice(provider, { ...base, invoiceNumber });
    return provider;
  };

  it("skips every number already in use, whoever typed it and however", async () => {
    const provider = await withUsed("INV-1006", " INV-1007 ", "OTHER-1008");
    const given = [];
    for (let i = 0; i < 4; i++) given.push((await createDraftInvoice(provider, base)).invoiceNumber);
    expect(given).toEqual(["INV-1005", "INV-1008", "INV-1009", "INV-1010"]);
    expect(await next(provider)).toBe(1011);
  });

  it("hands out only free numbers to callers that ask for the number first", async () => {
    const provider = await withUsed("INV-1005", "INV-1006");
    expect([await provider.assignNextInvoiceNumber(), await provider.assignNextInvoiceNumber()]).toEqual(["INV-1007", "INV-1008"]);
  });

  it("does not use a number up when the invoice is refused", async () => {
    const provider = await withUsed();
    await createDraftInvoice(provider, { ...base, id: "inv_same" });
    expect(await next(provider)).toBe(1006);
    await expect(createDraftInvoice(provider, { ...base, id: "inv_same" })).rejects.toThrow();
    await expect(createDraftInvoice(provider, { ...base, total: 5 })).rejects.toThrow(/total/);
    expect(await next(provider)).toBe(1006);
    expect((await createDraftInvoice(provider, base)).invoiceNumber).toBe("INV-1006");
  });

  // Neon has no transactions (see neon-provider.ts), so this cannot be promised there.
  it.skipIf(name === "neon")("gives simultaneous invoices different numbers", async () => {
    const provider = await withUsed("INV-1007");
    const made = await Promise.all(Array.from({ length: 5 }, () => createDraftInvoice(provider, base)));
    expect(made.map((i) => i.invoiceNumber).sort()).toEqual(["INV-1005", "INV-1006", "INV-1008", "INV-1009", "INV-1010"]);
  });

  it("keeps a typed number and leaves the counter alone", async () => {
    const provider = await withUsed();
    expect((await createDraftInvoice(provider, { ...base, invoiceNumber: "MINE" })).invoiceNumber).toBe("MINE");
    expect(await next(provider)).toBe(1005);
    await expect(createDraftInvoice(provider, { ...base, invoiceNumber: "MINE" })).rejects.toThrow(/already used/);
  });
});

describe("the hosted web app", () => {
  const local = getStorageProvider();
  afterEach(() => { setStorageProvider(local); vi.unstubAllGlobals(); });

  it("leaves the number to the server instead of counting in the browser", async () => {
    const requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
      requests.push({ method: init.method!, path: String(path), body: init.body ? JSON.parse(String(init.body)) : {} });
      return Response.json({ data: { id: "inv_1", invoiceNumber: "INV-1009", invoice: { numberPrefix: "INV-", nextNumber: 1007 } } });
    });
    setStorageProvider(new RestStorageProvider());
    const created = await createInvoiceDraft(base);
    expect(created.invoiceNumber).toBe("INV-1009");
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /api/v1/invoices"]);
    expect(requests[0].body).not.toHaveProperty("invoiceNumber");
  });
});
