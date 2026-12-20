// @vitest-environment jsdom
/** Changing one setting changes nothing else: every field, in every group, on every storage backend. */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "@/core/entities";
import type { SettingsPatch } from "@/core/storage";
import { settingsRevision } from "@/core/settings";
import type { StorageProvider as SavingProvider } from "@/core/storage";
/** A save based on a fresh read, as every careful client makes it. */
const fresh = async (provider: SavingProvider, patch: Parameters<SavingProvider["updateSettings"]>[0]) =>
  provider.updateSettings({ ...patch, revision: await settingsRevision(await provider.getSettings()) });
import { BACKENDS } from "./every-backend";

/** When the late-fee terms were saved. The server adds it; a patch cannot. */
const NOW = Date.UTC(2027, 0, 1);
/** Every stored setting, none of them at its default. */
const SAVED: Settings = {
  id: "singleton",
  business: { name: "Synthetic Co", ownerName: "Sam", email: "a@example.com", billingEmails: ["b@example.com"], address: "1 Test St", taxId: "T-1", paymentInstructions: "Wire" },
  invoice: { numberPrefix: "SYN-", nextNumber: 42, logoB64: "bG9nbw==", accentColor: "#123456", footerText: "Bye", paymentTermsDays: 30, defaultCurrency: "EUR",
    defaultTaxRegion: "EU", defaultTaxRate: 19, taxIdLabel: "VAT ID", defaultPaymentMethod: "Bank", amountInWordsDefault: true },
  reckoning: { enabled: false, dayOfWeek: 1, hourOfDay: 9, lastCompletedAtMs: 5 },
  expenseCategories: ["Alpha", "Beta"],
  appearance: { theme: "dark" },
  dunning: { enabled: true, reminderDays: [3, 9], escalatingTone: false, lateFee: { enabled: true, type: "percent", amount: 5, graceDays: 4, recurring: "monthly", maxTotal: 50, appliesFrom: NOW, currency: "EUR" } },
  tax: { setAsidePercent: 0.4 },
  analytics: { weeklyBillableTargetHours: 25, monthlyRevenueTarget: 9000 },
  pluginSettings: { "stripe-payments": { enabled: false, statementDescriptor: "SYN" }, other: { key: "value" } },
};
const OTHER: Record<string, unknown> = { theme: "light", defaultTaxRegion: "US", type: "flat", recurring: "once", defaultCurrency: "USD" };
const changed = (key: string, value: unknown): unknown => OTHER[key]
  ?? (typeof value === "number" ? value / 2 : typeof value === "boolean" ? !value : typeof value === "string" ? `${value}x` : [...(value as unknown[])].slice(0, 1));

type Tree = { [key: string]: unknown };
const isGroup = (value: unknown): value is Tree => typeof value === "object" && value !== null && !Array.isArray(value);
/** One path per single field, however deeply it is nested. */
const fields = (group: Tree, path: string[] = []): string[][] =>
  Object.entries(group).flatMap(([key, value]) => isGroup(value) ? fields(value, [...path, key]) : [[...path, key]]);
const read = (tree: Tree, path: string[]) => path.reduce<unknown>((node, key) => (node as Tree)[key], tree);
const only = (path: string[], value: unknown): Tree => ({ [path[0]]: path.length === 1 ? value : only(path.slice(1), value) });
const withField = (tree: Tree, [key, ...rest]: string[], value: unknown): Tree =>
  ({ ...tree, [key]: rest.length === 0 ? value : withField(tree[key] as Tree, rest, value) });

const without = <T extends object, K extends keyof T>(from: T, key: K) =>
  Object.fromEntries(Object.entries(from).filter(([k]) => k !== key)) as Omit<T, K>;
const terms = without(without(SAVED.dunning.lateFee, "appliesFrom"), "currency");
const patch: SettingsPatch = { ...without(SAVED, "id"), dunning: { ...SAVED.dunning, lateFee: terms } };
const all = SAVED as unknown as Tree;

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

describe.each(BACKENDS)("settings on %s", (_name, open) => {
  it("changes one field at a time and leaves its neighbours alone", async () => {
    const provider = await open();
    expect(await fresh(provider, patch)).toEqual(SAVED);
    const paths = fields(patch as unknown as Tree);
    expect(new Set(paths.map(([group]) => group))).toEqual(new Set(Object.keys(patch)));
    for (const path of paths) {
      // A late-fee type needs its own amount; see the test below.
      if (path.join(".") === "dunning.lateFee.type") continue;
      const value = changed(path.at(-1)!, read(all, path));
      // Turning late fees off also forgets when they were turned on, but not the currency of the amounts.
      const expected = path.join(".") === "dunning.lateFee.enabled"
        ? withField(all, ["dunning", "lateFee"], { ...terms, enabled: false, currency: "EUR" }) : withField(all, path, value);
      expect(await fresh(provider, only(path, value) as SettingsPatch), path.join(".")).toEqual(expected);
      expect(await provider.getSettings(), path.join(".")).toEqual(expected);
      expect(await fresh(provider, only(path, read(all, path)) as SettingsPatch)).toEqual(SAVED);
    }
  });

  it("changes nothing when a patch or one of its groups is empty", async () => {
    const provider = await open();
    await fresh(provider, patch);
    expect(await fresh(provider, {})).toEqual(SAVED);
    expect(await fresh(provider, { dunning: { lateFee: {} }, tax: {}, analytics: {}, pluginSettings: { other: {} } })).toEqual(SAVED);
    expect(await fresh(provider, { dunning: undefined, business: undefined, expenseCategories: undefined })).toEqual(SAVED);
    expect(await fresh(provider, { dunning: null, analytics: [], expenseCategories: null } as never)).toEqual(SAVED);
  });

  it("keeps track of when late-fee terms start to apply", async () => {
    const provider = await open();
    const save = async (at: number, change: SettingsPatch["dunning"]) => {
      vi.setSystemTime(at);
      return (await fresh(provider, { dunning: change })).dunning.lateFee.appliesFrom;
    };
    // Setting terms is not turning fees on; a caller cannot claim an earlier start.
    expect(await save(NOW, { lateFee: { amount: 9 } })).toBeUndefined();
    expect(await save(NOW + 1, { lateFee: { enabled: true, appliesFrom: 5 } as never })).toBe(NOW + 1);
    // Saving the same again, or something else, does not move it.
    expect(await save(NOW + 2, { lateFee: { enabled: true, amount: 9, maxTotal: null } })).toBe(NOW + 1);
    expect(await save(NOW + 3, { reminderDays: [5] })).toBe(NOW + 1);
    // Changed terms start again from now.
    let at = NOW + 10;
    for (const change of [{ amount: 8 }, { type: "flat" as const, amount: 30 }, { graceDays: 3 }, { recurring: "once" as const }, { maxTotal: 40 }, { maxTotal: null }])
      expect(await save(++at, { lateFee: change }), JSON.stringify(change)).toBe(at);
    // The same number in another currency is another fee.
    await save(++at, { lateFee: { type: "flat", amount: 30 } });
    await fresh(provider, { invoice: { defaultCurrency: "EUR" } });
    expect(await save(++at, { lateFee: { amount: 30, currency: "EUR" } })).toBe(at);
    // Nothing that fell due while reminders or fees were off is charged later.
    expect(await save(NOW + 30, { enabled: false })).toBe(at);
    expect(await save(NOW + 31, { enabled: true })).toBe(NOW + 31);
    expect(await save(NOW + 40, { lateFee: { enabled: false } })).toBeUndefined();
    expect(await save(NOW + 41, { lateFee: { enabled: true } })).toBe(NOW + 41);
  });

  it("fixes the currency of late-fee amounts when fees are turned on", async () => {
    const provider = await open();
    const save = async (change: SettingsPatch) => (await fresh(provider, change)).dunning.lateFee.currency;
    const currency = (defaultCurrency: string) => ({ invoice: { defaultCurrency } });
    expect(await save({ ...currency("INR"), dunning: { lateFee: { type: "flat", amount: 2000 } } })).toBe("INR");
    await expect(save({ dunning: { lateFee: { enabled: true, currency: "JPY" } } })).rejects.toThrow();
    expect(await save({ dunning: { lateFee: { enabled: true } } })).toBe("INR");
    expect(await save(currency("USD"))).toBe("INR");
    await expect(save({ ...currency("EUR"), dunning: { lateFee: { enabled: true, amount: 25 } } })).rejects.toThrow();
    expect(await save(currency("EUR"))).toBe("INR");
    expect(await save({ dunning: { lateFee: { enabled: false } } })).toBe("INR");
    await expect(save({ dunning: { lateFee: { enabled: true } } })).rejects.toThrow();
    expect(await save({ dunning: { lateFee: { enabled: true, amount: 25 } } })).toBe("EUR");
    // Only a percentage names no money, so the first amount added to it is in today's currency.
    await save({ dunning: { lateFee: { type: "percent", amount: 5 } } });
    expect(await save({ ...currency("GBP"), dunning: { lateFee: { maxTotal: 40 } } })).toBe("GBP");
    expect(await save(currency("USD"))).toBe("GBP");
  });

  it("refuses a late-fee type without its amount, or a percentage above 50, and changes nothing", async () => {
    const provider = await open();
    await fresh(provider, patch);
    for (const lateFee of [{ type: "flat" as const }, { amount: 51 }, { enabled: true, type: "percent" as const, amount: 2000 }]) {
      // Nothing else in the same save is kept either.
      await expect(fresh(provider, { tax: { setAsidePercent: 0.1 }, dunning: { lateFee } })).rejects.toThrow();
      expect(await provider.getSettings()).toEqual(SAVED);
    }
    expect((await fresh(provider, { dunning: { lateFee: { type: "flat", amount: 30 } } })).dunning)
      .toEqual({ ...SAVED.dunning, lateFee: { ...SAVED.dunning.lateFee, type: "flat", amount: 30 } });
  });

  it("removes the late-fee cap", async () => {
    const provider = await open();
    await fresh(provider, patch);
    const { lateFee } = (await fresh(provider, { dunning: { lateFee: { maxTotal: null } } })).dunning;
    expect(lateFee).not.toHaveProperty("maxTotal");
    expect(lateFee).toMatchObject({ enabled: true, amount: 5 });
    expect((await provider.getSettings()).dunning.lateFee).toEqual(lateFee);
  });

  it("replaces a list whole", async () => {
    const provider = await open();
    await fresh(provider, patch);
    const after = await fresh(provider, { expenseCategories: ["Only"], dunning: { reminderDays: [1] } });
    expect(after).toEqual({ ...SAVED, expenseCategories: ["Only"], dunning: { ...SAVED.dunning, reminderDays: [1] } });
  });

  it("keeps defaults for what was never set", async () => {
    const provider = await open();
    const before = await provider.getSettings();
    const after = await fresh(provider, { analytics: { monthlyRevenueTarget: 1 }, dunning: { lateFee: { amount: 7 } } });
    expect(after).toEqual({ ...before, analytics: { ...before.analytics, monthlyRevenueTarget: 1 },
      dunning: { ...before.dunning, lateFee: { ...before.dunning.lateFee, amount: 7 } } });
  });
});
