// @vitest-environment jsdom
/** Changing one setting changes nothing else: every field, in every group, on every storage backend. */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import type { Settings } from "@/core/entities";
import type { SettingsPatch } from "@/core/storage";
import { BACKENDS } from "./every-backend";

/** Every stored setting, none of them at its default. */
const SAVED: Settings = {
  id: "singleton",
  business: { name: "Synthetic Co", ownerName: "Sam", email: "a@example.com", billingEmails: ["b@example.com"], address: "1 Test St", taxId: "T-1", paymentInstructions: "Wire" },
  invoice: { numberPrefix: "SYN-", nextNumber: 42, logoB64: "bG9nbw==", accentColor: "#123456", footerText: "Bye", paymentTermsDays: 30, defaultCurrency: "EUR",
    defaultTaxRegion: "EU", defaultTaxRate: 19, taxIdLabel: "VAT ID", defaultPaymentMethod: "Bank", amountInWordsDefault: true },
  reckoning: { enabled: false, dayOfWeek: 1, hourOfDay: 9, lastCompletedAtMs: 5 },
  expenseCategories: ["Alpha", "Beta"],
  appearance: { theme: "dark" },
  dunning: { enabled: true, reminderDays: [3, 9], escalatingTone: false, lateFee: { enabled: true, type: "percent", amount: 5, graceDays: 4, recurring: "monthly", maxTotal: 50 } },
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

const patch: SettingsPatch = Object.fromEntries(Object.entries(SAVED).filter(([key]) => key !== "id"));
const all = SAVED as unknown as Tree;

describe.each(BACKENDS)("settings on %s", (_name, open) => {
  it("changes one field at a time and leaves its neighbours alone", async () => {
    const provider = await open();
    expect(await provider.updateSettings(patch)).toEqual(SAVED);
    const paths = fields(patch as unknown as Tree);
    expect(new Set(paths.map(([group]) => group))).toEqual(new Set(Object.keys(patch)));
    for (const path of paths) {
      const value = changed(path.at(-1)!, read(all, path));
      const expected = withField(all, path, value);
      expect(await provider.updateSettings(only(path, value) as SettingsPatch), path.join(".")).toEqual(expected);
      expect(await provider.getSettings(), path.join(".")).toEqual(expected);
      expect(await provider.updateSettings(only(path, read(all, path)) as SettingsPatch)).toEqual(SAVED);
    }
  });

  it("changes nothing when a patch or one of its groups is empty", async () => {
    const provider = await open();
    await provider.updateSettings(patch);
    expect(await provider.updateSettings({})).toEqual(SAVED);
    expect(await provider.updateSettings({ dunning: { lateFee: {} }, tax: {}, analytics: {}, pluginSettings: { other: {} } })).toEqual(SAVED);
    expect(await provider.updateSettings({ dunning: undefined, business: undefined, expenseCategories: undefined })).toEqual(SAVED);
    expect(await provider.updateSettings({ dunning: null, analytics: [], expenseCategories: null } as never)).toEqual(SAVED);
  });

  it("replaces a list whole", async () => {
    const provider = await open();
    await provider.updateSettings(patch);
    const after = await provider.updateSettings({ expenseCategories: ["Only"], dunning: { reminderDays: [1] } });
    expect(after).toEqual({ ...SAVED, expenseCategories: ["Only"], dunning: { ...SAVED.dunning, reminderDays: [1] } });
  });

  it("keeps defaults for what was never set", async () => {
    const provider = await open();
    const before = await provider.getSettings();
    const after = await provider.updateSettings({ analytics: { monthlyRevenueTarget: 1 }, dunning: { lateFee: { amount: 7 } } });
    expect(after).toEqual({ ...before, analytics: { ...before.analytics, monthlyRevenueTarget: 1 },
      dunning: { ...before.dunning, lateFee: { ...before.dunning.lateFee, amount: 7 } } });
  });
});
