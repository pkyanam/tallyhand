/**
 * Which saves need a revision. The rule: a save that changes neither late fees
 * nor whether reminders run is never refused because of the late-fee state,
 * whatever that state is and whichever setting it changes.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Settings } from "./entities";
import { pauseLateFees, saveSettings, settingsRevision } from "./settings";
import type { SettingsPatch } from "./storage";

type Tree = { [key: string]: unknown };
const isGroup = (value: unknown): value is Tree => typeof value === "object" && value !== null && !Array.isArray(value);

/** A save based on a fresh read. */
const save = async (current: Settings, patch: SettingsPatch, now = 1) => saveSettings(current, { ...patch, revision: await settingsRevision(current) }, now);
/** A save that names no revision: the refusal, or undefined. */
const refusal = (current: Settings, patch: SettingsPatch) => saveSettings(current, patch, 9).then(() => undefined, (error: Error) => error.message);

const FEES = {
  "flat 25": { type: "flat", amount: 25 },
  "10 percent": { type: "percent", amount: 10 },
  "10 percent, capped at 40": { type: "percent", amount: 10, maxTotal: 40 },
} as const;

/** Every late-fee state a workspace can be in, for one set of terms. */
const STATES = ["off", "on, reminders on", "on, reminders off", "paused", "off after a restore"] as const;
async function states(terms: (typeof FEES)[keyof typeof FEES]): Promise<Record<(typeof STATES)[number], Settings>> {
  const full: Settings = {
    ...DEFAULT_SETTINGS,
    business: { ...DEFAULT_SETTINGS.business, name: "Synthetic Co", email: "a@example.com", billingEmails: ["b@example.com"] },
    invoice: { ...DEFAULT_SETTINGS.invoice, logoB64: "bG9nbw==", footerText: "Thanks" },
    pluginSettings: { other: { key: "value" } },
  };
  const off = await save(full, { dunning: { enabled: true, lateFee: { enabled: false, graceDays: 5, recurring: "once", ...terms } } });
  const on = await save(off, { dunning: { lateFee: { enabled: true } } }, 2);
  const remindersOff = await save(on, { dunning: { enabled: false } }, 3);
  const paused = { ...on, dunning: { ...on.dunning, lateFee: { ...on.dunning.lateFee, appliesFrom: undefined } } };
  delete paused.dunning.lateFee.appliesFrom;
  return { off, "on, reminders on": on, "on, reminders off": remindersOff, paused, "off after a restore": pauseLateFees(on, 4) };
}

const OTHER: Record<string, unknown> = { defaultCurrency: "EUR", theme: "dark", defaultTaxRegion: "EU" };
const changed = (key: string, value: unknown): unknown => OTHER[key]
  ?? (typeof value === "number" ? value + 1 : typeof value === "boolean" ? !value : typeof value === "string" ? `${value}x` : Array.isArray(value) ? [...value, value[0] ?? "Extra"] : "set");
const only = (path: string[], value: unknown): Tree => ({ [path[0]]: path.length === 1 ? value : only(path.slice(1), value) });
const read = (tree: Tree, path: string[]) => path.reduce<unknown>((node, key) => (node as Tree)?.[key], tree);
/** One path per single field, however deeply nested, leaving out the two that start or change late fees. */
const unrelated = (group: Tree, path: string[] = []): string[][] =>
  Object.entries(group).flatMap(([key, value]) => {
    const here = [...path, key], name = here.join(".");
    if (name === "id" || name === "restoredAt" || name === "dunning.enabled" || name === "dunning.lateFee") return [];
    return isGroup(value) ? unrelated(value, here) : [here];
  });

describe.each(Object.entries(FEES))("with %s", (_label, terms) => {
  it.each(STATES)("a save that leaves late fees and reminders alone needs no revision when fees are %s", async (state) => {
    const current = (await states(terms))[state];
    const paths = unrelated(current as unknown as Tree);
    // Every top-level group is swept, not only the ones the test author thought of.
    const groups = new Set(paths.map(([group]) => group));
    for (const group of Object.keys(DEFAULT_SETTINGS)) if (group !== "id") expect(groups.has(group) || group === "dunning", group).toBe(true);
    expect(groups.has("pluginSettings")).toBe(true);
    for (const path of paths) {
      const patch = only(path, changed(path.at(-1)!, read(current as unknown as Tree, path))) as SettingsPatch;
      expect(await refusal(current, patch), path.join(".")).toBeUndefined();
    }
    // The page saves whole groups.
    for (const group of Object.keys(current) as Array<keyof Settings>) {
      const value = current[group];
      if (!isGroup(value) || group === "dunning") continue;
      const patch = { [group]: { ...value, ...(group === "invoice" ? { defaultCurrency: "EUR" } : {}) } } as SettingsPatch;
      expect(await refusal(current, patch), `whole ${group}`).toBeUndefined();
    }
  });
});

describe("a default-currency change under late fees", () => {
  const on = async (terms: (typeof FEES)[keyof typeof FEES]) => (await states(terms))["on, reminders on"];

  it("leaves a percentage fee charging, unchanged, and needs no revision", async () => {
    const current = await on(FEES["10 percent"]);
    const next = await saveSettings(current, { invoice: { defaultCurrency: "EUR" } }, 9);
    expect(next.dunning.lateFee).toMatchObject({ enabled: true, type: "percent", amount: 10, appliesFrom: current.dunning.lateFee.appliesFrom });
  });

  it("keeps flat amounts in the currency they were entered in, so the run and the page say only those invoices are charged", async () => {
    for (const terms of [FEES["flat 25"], FEES["10 percent, capped at 40"]]) {
      const current = await on(terms);
      const next = await saveSettings(current, { invoice: { defaultCurrency: "EUR" } }, 9);
      expect(next.dunning.lateFee.currency).toBe("USD");
      expect(next.dunning.lateFee.appliesFrom).toBe(current.dunning.lateFee.appliesFrom);
    }
  });
});

describe("the revision", () => {
  it("is the first 64 bits of a SHA-256 of the settings, in canonical order, so every field counts", async () => {
    const { createHash } = await import("node:crypto");
    const base: Settings = { ...DEFAULT_SETTINGS, business: { ...DEFAULT_SETTINGS.business, name: "Synthetic Co" } };
    const revision = await settingsRevision(base);
    expect(revision).toMatch(/^[0-9a-f]{16}$/);
    // Key order does not matter.
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as unknown as Settings;
    expect(await settingsRevision(reordered)).toBe(revision);
    // A change near the start of the text changes both halves, not only one.
    const other = await settingsRevision({ ...base, business: { ...base.business, name: "Synthetic Cp" } });
    expect([other.slice(0, 8) !== revision.slice(0, 8), other.slice(8) !== revision.slice(8)]).toEqual([true, true]);
    // Checked against Node's own SHA-256 of the same canonical text.
    const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
      : isGroup(value) ? Object.fromEntries(Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => [k, sorted(value[k])])) : value;
    const { normalizeSettings } = await import("./settings");
    expect(revision).toBe(createHash("sha256").update(JSON.stringify(sorted(normalizeSettings(base)))).digest("hex").slice(0, 16));
  });
});
