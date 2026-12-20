/** A patch changes only the fields it names — in every patch schema, and end to end for recurring schedules. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import * as validation from "@/server/validation";
import type { RecurringSchedule } from "@/core/recurring";
import { dataOf, jsonBody, makeRequest, readJson, setupApiEnv, teardownApiEnv } from "./helpers";
import { api, seed } from "./billing-fixture";
import { GET, PATCH } from "../recurring-schedules/[id]/route";

const schemas = Object.entries(validation).filter(([name]) => name.endsWith("PatchSchema")) as Array<[string, z.ZodObject]>;

/** A valid value for each field that a plain string, number or boolean does not satisfy. */
const SAMPLES: Record<string, unknown> = {
  invoiceType: "Invoice", mode: "fixed", frequency: "monthly",
  lineItems: [{ description: "Fee", quantity: 1, rate: 1 }], lines: [{ label: "Design", rate: 1 }], tags: ["x"],
  quarter: 1, taxYear: 2026, jurisdiction: "federal", email: "a@example.com", currency: "USD", taxRegion: "US", template: "default",
  business: { name: "x" }, invoice: { numberPrefix: "A-" }, reckoning: { enabled: true }, appearance: { theme: "dark" },
  dunning: { lateFee: { amount: 1 } }, tax: { setAsidePercent: 0.1 }, analytics: { monthlyRevenueTarget: 1 },
  expenseCategories: ["Travel"], pluginSettings: { p: { a: 1 } },
};
/** The last four cover type and status, whose allowed values differ between records. */
const candidates = (field: string): unknown[] => [
  ...(field in SAMPLES ? [SAMPLES[field]] : []), "x", 1, true, "sow", "prepaid-hours", "draft", "active"];

describe("patch schemas", () => {
  it("covers every patch schema in the validation layer", () => {
    expect(schemas.map(([name]) => name).sort()).toEqual([
      "clientPatchSchema", "contractPatchSchema", "expensePatchSchema", "invoicePatchSchema", "mileagePatchSchema", "projectPatchSchema",
      "rateCardPatchSchema", "recurringSchedulePatchSchema", "retainerPatchSchema", "settingsPatchSchema", "taskPatchSchema", "taxPaymentPatchSchema",
    ]);
  });
  it.each(schemas)("%s yields nothing for an empty patch, and one field for one field", (_name, schema) => {
    expect(schema.parse({})).toEqual({});
    for (const field of Object.keys(schema.shape)) {
      const value = candidates(field).find((sample) => schema.safeParse({ [field]: sample }).success);
      expect(value, `needs a sample value for ${field}`).toBeDefined();
      expect(schema.parse({ [field]: value }), field).toEqual({ [field]: value });
    }
  });
});

describe("recurring schedules", () => {
  let db: string;
  beforeAll(() => { db = setupApiEnv(); });
  afterAll(() => teardownApiEnv(db));
  const lineItems = [{ description: "Monthly fee", quantity: 1, rate: 2000 }];
  const patch = async (id: string, body: object) => {
    const res = await readJson(await PATCH(makeRequest(`/api/v1/recurring-schedules/${id}`, { method: "PATCH", body: jsonBody(body) }), { params: Promise.resolve({ id }) }));
    expect(res.status).toBe(200);
    return dataOf<RecurringSchedule>(res.body);
  };

  it("keeps a fixed schedule's lines when it is paused, resumed or advanced, and still bills them", async () => {
    const { clientId } = await seed();
    const created = await api.createSchedule({ clientId, name: "Retainer", mode: "fixed", frequency: "monthly", interval: 1, lineItems, startDate: Date.now() });
    const { id } = created.data;
    expect((await patch(id, { status: "paused" })).lineItems).toEqual(lineItems);
    expect((await patch(id, { status: "active" })).lineItems).toEqual(lineItems);
    // What the web app's automatic run writes after the first invoice.
    expect((await patch(id, { nextRunAt: Date.now() + 1, lastRunAt: Date.now(), occurrences: 1 })).lineItems).toEqual(lineItems);
    const run = await api.runSchedule(id);
    expect(run.data.skipped).toBeNull();
    expect((await api.getInvoice(run.data.invoiceId!)).data.total).toBe(2000);
    const stored = await readJson(await GET(makeRequest(`/api/v1/recurring-schedules/${id}`), { params: Promise.resolve({ id }) }));
    expect(dataOf<RecurringSchedule>(stored.body).lineItems).toEqual(lineItems);
  });

  it("still replaces the lines when the patch names them", async () => {
    const { clientId } = await seed();
    const created = await api.createSchedule({ clientId, name: "Retainer", mode: "fixed", frequency: "monthly", interval: 1, lineItems, startDate: Date.now() });
    const next = [{ description: "New fee", quantity: 2, rate: 500 }];
    expect((await patch(created.data.id, { lineItems: next })).lineItems).toEqual(next);
  });
});
