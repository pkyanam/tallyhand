import { DEFAULT_SETTINGS, type Settings } from "@/core/entities";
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

/**
 * Keep `lateFee.appliesFrom`: no fee is charged without it, and none that fell
 * due before it. It starts when a save says `enabled: true`, so terms saved
 * before fees worked stay paused until the customer turns fees on again. It
 * moves forward when the terms change or reminders are turned back on, and goes
 * when fees are turned off. Callers cannot set it.
 */
function trackLateFeeTerms(before: Settings, after: Settings, patch: SettingsPatch, now: number): Settings {
  const was = before.dunning.lateFee;
  const lateFee = { ...after.dunning.lateFee };
  delete lateFee.appliesFrom;
  if (lateFee.maxTotal == null) delete lateFee.maxTotal;
  const confirmed = lateFee.enabled && (patch.dunning?.lateFee?.enabled === true || was.appliesFrom !== undefined);
  const changed = was.appliesFrom === undefined || (after.dunning.enabled && !before.dunning.enabled)
    || LATE_FEE_TERMS.some((term) => (was[term] ?? undefined) !== lateFee[term]);
  return { ...after, dunning: { ...after.dunning,
    lateFee: { ...lateFee, ...(confirmed ? { appliesFrom: changed ? now : was.appliesFrom } : {}) } } };
}

/** For imported settings: whoever restores them turns late fees on again, seeing the terms. */
export function pauseLateFees(settings: Settings): Settings {
  const lateFee = { ...settings.dunning.lateFee };
  delete lateFee.appliesFrom;
  return { ...settings, dunning: { ...settings.dunning, lateFee } };
}

/**
 * Apply a settings patch: only the fields it names change, however deeply they
 * are nested. Lists are replaced whole. Every storage backend must use this, so
 * that changing one setting cannot reset its neighbours on some of them.
 */
export function mergeSettings(current: Settings, patch: SettingsPatch, now = Date.now()): Settings {
  const merged = normalizeSettings({
    ...(mergeGroup(current as unknown as Group, patch as Group) as unknown as Settings),
    id: "singleton",
  });
  return trackLateFeeTerms(current, merged, patch, now);
}
