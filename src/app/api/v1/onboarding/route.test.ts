import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { GET, POST } from "./route";
import { makeRequest, setupApiEnv, teardownApiEnv } from "../_tests/helpers";
import { getServerProvider } from "@/server/provider";
import { settingsRevision } from "@/core/settings";

describe("agent onboarding", () => {
  let db: string;
  beforeEach(() => { db = setupApiEnv(); });
  afterEach(() => teardownApiEnv(db));
  it("time tracking is ready without inventing invoice setup blockers", async () => {
    const data = (await (await GET(makeRequest("/api/v1/onboarding"))).json()).data;
    expect(data.ready).toBe(true);
    expect(data.readinessByIntent.invoicing).toBe(false);
    expect(data.missingConfiguration[0]).toMatchObject({ field: "business.name", blocking: false });
  });
  it("invoice intent returns actionable seller setup and existing defaults", async () => {
    const data = (await (await GET(makeRequest("/api/v1/onboarding?intent=invoicing"))).json()).data;
    expect(data.ready).toBe(false);
    expect(data.nextSteps[0]).toMatchObject({ method: "POST", path: "/api/v1/onboarding", requiresInput: ["business.name"] });
    expect(data.defaults.currency).toBe("USD");
  });
  it("validates without mutating on dry run and applies persisted settings idempotently", async () => {
    const body = { settings: { business: { name: "Actual Studio" } }, intent: "invoicing" };
    const dry = await POST(makeRequest("/api/v1/onboarding", { method: "POST", body: JSON.stringify({ ...body, dryRun: true }), headers: { "Idempotency-Key": "configure" } }));
    expect((await dry.json()).data.dryRun).toBe(true);
    expect((await getServerProvider().getSettings()).business.name).toBe("");
    const response = await POST(makeRequest("/api/v1/onboarding", { method: "POST", body: JSON.stringify(body), headers: { "Idempotency-Key": "configure" } }));
    expect((await response.json()).data.ready).toBe(true);
    await POST(makeRequest("/api/v1/onboarding", { method: "POST", body: JSON.stringify({ settings: { business: { name: "Changed" } } }), headers: { "Idempotency-Key": "configure" } }));
    expect((await getServerProvider().getSettings()).business.name).toBe("Actual Studio");
  });
  it("refuses and warns about late fees the way the settings route does", async () => {
    const setup = async (lateFee: object, dryRun = false) => {
      const res = await POST(makeRequest("/api/v1/onboarding", { method: "POST", body: JSON.stringify({ settings: { dunning: { lateFee } }, dryRun }) }));
      return { status: res.status, body: await res.json() };
    };
    for (const dryRun of [true, false])
      expect(await setup({ type: "flat" }, dryRun)).toMatchObject({ status: 400, body: { error: { message: expect.stringMatching(/Send the new amount together with the type\. Nothing was changed\./) } } });
    // Turning fees on says which settings it is based on.
    const revision = await settingsRevision(await getServerProvider().getSettings());
    expect((await setup({ enabled: true, type: "flat", amount: 25, currency: "USD" }, true)).status).toBe(409);
    const { body } = await (async () => {
      const res = await POST(makeRequest("/api/v1/onboarding", { method: "POST", body: JSON.stringify({ settings: { revision, dunning: { lateFee: { enabled: true, type: "flat", amount: 25, currency: "USD" } } }, dryRun: true }) }));
      return { body: await res.json() };
    })();
    expect(body.data.warnings).toEqual([expect.stringMatching(/^Saving this turns late fees on\..*\$25\.00/)]);
  });
  it("rejects invalid input, unknown intent, and missing credentials", async () => {
    expect((await GET(makeRequest("/api/v1/onboarding?intent=unknown"))).status).toBe(400);
    expect((await GET(makeRequest("/api/v1/onboarding", {}, false))).status).toBe(401);
    expect((await POST(makeRequest("/api/v1/onboarding", { method: "POST", body: JSON.stringify({ settings: { secret: true }, dryRun: true }) }))).status).toBe(400);
  });
});
