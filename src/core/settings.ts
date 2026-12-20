import { DEFAULT_SETTINGS, type Settings } from "@/core/entities";
import { describeLateFee, lateFeesOn, MAX_LATE_FEE_PERCENT, namesMoney, type LateFeePolicy } from "@/core/dunning";
import type { SettingsPatch } from "@/core/storage";

/** Deep-merge persisted settings with defaults so new fields survive migrations. */
export function normalizeSettings(raw: Settings): Settings {
  const normalizedTheme = raw.appearance?.theme === "dark" ? "dark" : "light";

  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    id: "singleton",
    business: { ...DEFAULT_SETTINGS.business, ...raw.business, billingEmails: Array.isArray(raw.business?.billingEmails) ? raw.business.billingEmails : [] },
    invoice: { ...DEFAULT_SETTINGS.invoice, ...raw.invoice },
    reckoning: {
      ...DEFAULT_SETTINGS.reckoning,
      ...raw.reckoning,
    },
    appearance: {
      ...DEFAULT_SETTINGS.appearance,
      ...raw.appearance,
      theme: normalizedTheme,
    },
    dunning: {
      ...DEFAULT_SETTINGS.dunning,
      ...raw.dunning,
      lateFee: {
        ...DEFAULT_SETTINGS.dunning.lateFee,
        ...raw.dunning?.lateFee,
      },
    },
    tax: { ...DEFAULT_SETTINGS.tax, ...raw.tax },
    analytics: { ...DEFAULT_SETTINGS.analytics, ...raw.analytics },
    expenseCategories:
      raw.expenseCategories?.length > 0
        ? [...raw.expenseCategories]
        : [...DEFAULT_SETTINGS.expenseCategories],
  };
}

type Group = Record<string, unknown>;
const isGroup = (value: unknown): value is Group =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function mergeGroup(current: Group, patch: Group): Group {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const before = next[key];
    if (isGroup(value)) next[key] = mergeGroup(isGroup(before) ? before : {}, value);
    // An empty value may clear an optional field such as the logo, but never a whole group or list.
    else if (!isGroup(before) && !(Array.isArray(before) && value == null)) next[key] = value;
  }
  return next;
}

/** Terms that decide a late fee. Changing one only affects fees that fall due afterwards. */
const LATE_FEE_TERMS = ["type", "amount", "graceDays", "recurring", "maxTotal"] as const;

/** Does this change give every amount of money in the terms it leads to? */
const restatesMoney = (after: LateFeePolicy, change: NonNullable<SettingsPatch["dunning"]>["lateFee"]) =>
  (after.type !== "flat" || change?.amount !== undefined) && (after.maxTotal == null || change?.maxTotal != null);

/**
 * Keep the two fields only the server sets.
 *
 * `appliesFrom`: no fee is charged without it, and none that fell due before it.
 * It starts when a save says `enabled: true`, so terms saved before fees worked
 * stay paused until the customer turns fees on again. It moves forward when the
 * terms change or reminders are turned back on, and goes when fees are turned off.
 *
 * `currency`: what the amounts of money are in, so that 2,000 rupees never
 * become 2,000 dollars. A new workspace currency does not change it. It is set
 * when fees are turned on, when terms that named no money get their first
 * amount, and when the amounts are entered while fees are off.
 */
function trackLateFeeTerms(before: Settings, after: Settings, patch: SettingsPatch, now: number): Settings {
  const was = before.dunning.lateFee;
  const lateFee = { ...after.dunning.lateFee };
  delete lateFee.appliesFrom;
  delete lateFee.currency;
  if (lateFee.maxTotal == null) delete lateFee.maxTotal;
  const wasOn = lateFeesOn(was);
  const today = workspaceCurrency(after);
  if (lateFee.enabled && (patch.dunning?.lateFee?.enabled === true || wasOn)) {
    const changed = !wasOn || (after.dunning.enabled && !before.dunning.enabled)
      || LATE_FEE_TERMS.some((term) => (was[term] ?? undefined) !== lateFee[term]);
    lateFee.appliesFrom = changed ? now : was.appliesFrom;
    lateFee.currency = wasOn && namesMoney(was) ? was.currency : today;
  } else if (namesMoney(lateFee)) {
    const currency = !wasOn && patch.dunning?.lateFee && restatesMoney(lateFee, patch.dunning.lateFee) ? today : was.currency;
    if (currency !== undefined) lateFee.currency = currency;
  }
  return { ...after, dunning: { ...after.dunning, lateFee } };
}

export const workspaceCurrency = (settings: Settings) => (settings.invoice.defaultCurrency || "USD").toUpperCase();

/** For imported settings: whoever restores them turns late fees on again, seeing the terms. */
export function pauseLateFees(settings: Settings): Settings {
  const lateFee = { ...settings.dunning.lateFee };
  delete lateFee.appliesFrom; // `currency` stays: the amounts are still in it
  return { ...settings, dunning: { ...settings.dunning, lateFee } };
}

/** A settings change that is refused, with a message safe to show a customer. */
export class SettingsRuleError extends Error {
  readonly status = 400;
}

/**
 * Why a late-fee change must be refused, or undefined. The type says what the
 * amount means and the currency what it is worth, so they are one decision:
 * 2,000 rupees must not become 2,000 percent, or 2,000 dollars, because only one
 * of them was changed.
 */
export function lateFeeProblem(current: Settings, patch: SettingsPatch): string | undefined {
  const change = patch.dunning?.lateFee;
  if (!change) return undefined;
  const was = current.dunning.lateFee;
  const type = change.type ?? was.type, amount = change.amount ?? was.amount;
  if (type !== was.type && change.amount === undefined) {
    return `The late-fee amount stands at ${was.amount}${was.type === "percent" ? "%" : ` (a flat amount${was.currency ? ` in ${was.currency}` : ""})`}, which would mean something else as ${type === "percent" ? "a percentage" : "a flat amount"}. Send the new amount together with the type.`;
  }
  const concernsRate = change.type !== undefined || change.amount !== undefined || change.enabled === true;
  // Turning fees off must always work, whatever is stored.
  if (concernsRate && change.enabled !== false && type === "percent" && amount > MAX_LATE_FEE_PERCENT) {
    return `A late fee of ${amount}% is more than ${MAX_LATE_FEE_PERCENT}%, which is taken for a mistake. Use a lower rate, or a flat amount.`;
  }
  const after: LateFeePolicy = { ...was, ...change, maxTotal: (change.maxTotal === undefined ? was.maxTotal : change.maxTotal) ?? undefined };
  const today = workspaceCurrency({ ...current, invoice: { ...current.invoice, ...patch.invoice } });
  if (change.enabled === true && !lateFeesOn(was) && namesMoney(after) && namesMoney(was)
    && was.currency !== undefined && was.currency !== today && !restatesMoney(after, change)) {
    return `Your late-fee amounts were entered in ${was.currency}, and your default currency is now ${today}. Send every amount again, for ${today}, together with enabled: true.`;
  }
  return undefined;
}

/**
 * Apply a settings patch: only the fields it names change, however deeply they
 * are nested. Lists are replaced whole. Every storage backend must use this, so
 * that changing one setting cannot reset its neighbours on some of them.
 * Throws `SettingsRuleError` for a change that must not be stored.
 */
export function mergeSettings(current: Settings, patch: SettingsPatch, now = Date.now()): Settings {
  const problem = lateFeeProblem(current, patch);
  if (problem) throw new SettingsRuleError(problem);
  const merged = normalizeSettings({
    ...(mergeGroup(current as unknown as Group, patch as Group) as unknown as Settings),
    id: "singleton",
  });
  return trackLateFeeTerms(current, merged, patch, now);
}

/** What a preview of a settings change must point out: that clients will be charged, and how much. */
export function lateFeeWarnings(current: Settings, patch: SettingsPatch): string[] {
  const unsaved = -1; // stands for the moment of saving
  const { dunning } = mergeSettings(current, patch, unsaved);
  const { currency } = dunning.lateFee;
  if (!dunning.enabled || dunning.lateFee.appliesFrom !== unsaved || currency === undefined) return [];
  const wasOn = current.dunning.enabled && lateFeesOn(current.dunning.lateFee);
  return [`Saving this ${wasOn ? "changes your late fees" : "turns late fees on"}. ${describeLateFee(dunning.lateFee, currency)} Only fees that fall due after you save are charged.`];
}
