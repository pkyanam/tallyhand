// @vitest-environment jsdom
/**
 * Two saves started together: the revision check and the write are one step,
 * so a revision is used once, and a save that needs none loses nothing. Neon
 * has no transactions and the browser's store serves one person, so they are
 * left out; see the providers.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { settingsRevision } from "@/core/settings";
import { BACKENDS } from "./every-backend";

const ATOMIC = BACKENDS.filter(([name]) => ["sqlite", "convex", "postgres"].includes(name));
/** "saved", or 409 when refused as stale: Convex says so with its CONFLICT code. */
const outcome = (p: Promise<unknown>) => p.then(() => "saved", (error: { status?: number; data?: { code?: string } }) =>
  error.status ?? (error.data?.code === "CONFLICT" ? 409 : String(error)));

describe.each(ATOMIC)("settings saves at the same time on %s", (_name, open) => {
  it("accept one revision once", async () => {
    const provider = await open();
    const revision = await settingsRevision(await provider.getSettings());
    const on = (amount: number) => provider.updateSettings({ revision, dunning: { lateFee: { enabled: true, type: "flat", amount, currency: "USD" } } });
    const results = await Promise.all([outcome(on(25)), outcome(on(40))]);
    expect([...results].sort()).toEqual([409, "saved"]);
    // The stored amount is the one the accepted save sent.
    const amount = (await provider.getSettings()).dunning.lateFee.amount;
    expect(amount === 25 ? results[0] : results[1]).toBe("saved");
  });

  it("lose nothing when a save without a revision runs beside one with it", async () => {
    const provider = await open();
    const revision = await settingsRevision(await provider.getSettings());
    const results = await Promise.all([
      outcome(provider.updateSettings({ business: { name: "Synthetic Co" } })),
      outcome(provider.updateSettings({ revision, dunning: { lateFee: { enabled: true, type: "flat", amount: 25, currency: "USD" } } })),
    ]);
    const settings = await provider.getSettings();
    expect(results[0]).toBe("saved");
    expect(settings.business.name).toBe("Synthetic Co");
    // The turn-on was based on settings that changed under it, unless it went first.
    if (results[1] === "saved") expect(settings.dunning.lateFee.amount).toBe(25);
    else expect([results[1], settings.dunning.lateFee.enabled]).toEqual([409, false]);
  });
});

describe("Convex's answer to a refused save", () => {
  // The app turns CONFLICT into 409 and BAD_REQUEST into 400 (src/lib/db/convex-client.ts); a
  // stale save reported as BAD_REQUEST would tell the caller its request was malformed.
  const code = (p: Promise<unknown>) => p.then(() => "saved", (error: { data?: { code?: string } }) => error.data?.code);
  it("is CONFLICT for a stale revision and for a missing one, and BAD_REQUEST for a rule", async () => {
    const provider = (await ATOMIC.find(([name]) => name === "convex")![1]());
    const turnOn = { dunning: { lateFee: { enabled: true, type: "flat" as const, amount: 25, currency: "USD" } } };
    expect(await code(provider.updateSettings({ ...turnOn, revision: "0000000000000000" }))).toBe("CONFLICT");
    expect(await code(provider.updateSettings(turnOn))).toBe("CONFLICT");
    expect(await code(provider.updateSettings({ dunning: { lateFee: { type: "flat" } } }))).toBe("BAD_REQUEST");
  });
});
