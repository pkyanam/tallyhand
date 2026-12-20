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

/**
 * Apply a settings patch: only the fields it names change, however deeply they
 * are nested. Lists are replaced whole. Every storage backend must use this, so
 * that changing one setting cannot reset its neighbours on some of them.
 */
export function mergeSettings(current: Settings, patch: SettingsPatch): Settings {
  return normalizeSettings({
    ...(mergeGroup(current as unknown as Group, patch as Group) as unknown as Settings),
    id: "singleton",
  });
}
