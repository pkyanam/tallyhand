import { DEFAULT_SETTINGS, type Settings } from "@/core/entities";
import { describeLateFee, lateFeesOn, MAX_LATE_FEE_PERCENT, namesMoney, type LateFeePolicy } from "@/core/dunning";
import type { SettingsPatch } from "@/core/storage";

/** Fields a reply may carry beside the settings; never part of them. */
const REPLY_ONLY = new Set(["revision", "warnings"]);

/** Deep-merge persisted settings with defaults so new fields survive migrations. */
export function normalizeSettings(raw: Settings): Settings {
  const normalizedTheme = raw.appearance?.theme === "dark" ? "dark" : "light";

  // A client may have stored a reply whole: its reply-only fields are not settings.
  const stored = Object.fromEntries(Object.entries(raw).filter(([key]) => !REPLY_ONLY.has(key))) as unknown as Settings;
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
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

type LateFeeChange = NonNullable<NonNullable<SettingsPatch["dunning"]>["lateFee"]>;
const MONEY = ["amount", "maxTotal"] as const;
type MoneyKey = (typeof MONEY)[number];
const namesKey = (terms: LateFeePolicy, key: MoneyKey) => (key === "amount" ? terms.type === "flat" : terms.maxTotal !== undefined);
/** What to send, without the stored numbers: an example that held them would invite copying them. */
const askFor = (terms: LateFeePolicy, currency: string) =>
  `${MONEY.filter((key) => namesKey(terms, key)).map((key) => `"${key}"`).join(" and ")} in ${currency}, with "currency":"${currency}"`;

/** The late-fee terms a change leads to, before the server adds its own fields. */
const termsAfter = (was: LateFeePolicy, change: LateFeeChange): LateFeePolicy =>
  ({ ...was, ...change, currency: was.currency, maxTotal: (change.maxTotal === undefined ? was.maxTotal : change.maxTotal) ?? undefined });

/**
 * Which currency the amounts of money are in after a change: one the customer
 * chose them in, or undefined when that is not known ("not confirmed").
 *
 * An amount is chosen when its number changes, or when the change names the
 * currency. The same number sent again proves nothing: a page or script resends
 * what it read, and 2,000 rupees must not come back as 2,000 dollars.
 */
function feeCurrency(was: LateFeePolicy, change: LateFeeChange, today: string): { currency?: string; problem?: string } {
  const after = termsAfter(was, change);
  const money = MONEY.filter((key) => namesKey(after, key));
  const changed = money.filter((key) => !namesKey(was, key) || was[key] !== after[key]);
  const recorded = namesMoney(was) ? was.currency : undefined;
  const named = change.currency?.trim().toUpperCase();

  if (money.length === 0) return {};
  if (named !== undefined && named !== recorded) {
    if (named !== today) return { problem: `Late-fee amounts can be in your default currency, ${today}${recorded && recorded !== today ? `, or stay in ${recorded}` : ""}, not in ${named}.` };
    if (money.some((key) => change[key] === undefined)) return { problem: `To have your late-fee amounts in ${today}, send ${askFor(after, today)}.` };
    return { currency: today };
  }
  if (named !== undefined || changed.length === 0 || recorded === today) return { currency: recorded };
  if (lateFeesOn(was) && recorded !== undefined) {
    return { problem: `Your late-fee amounts are in ${recorded}, and your default currency is now ${today}. Say which one the new amount is in: add "currency":"${recorded}" to stay in ${recorded}, or send ${askFor(after, today)}. Ask the customer which they mean; do not guess.` };
  }
  return { currency: changed.length === money.length ? today : undefined };
}

/**
 * Keep the two fields that say whether and how a fee may be charged.
 *
 * `appliesFrom`: no fee is charged without it, and none that fell due before it.
 * It starts when a save says `enabled: true`, so terms saved before fees worked
 * stay paused until the customer turns fees on again. It moves forward when the
 * terms change or reminders are turned back on, and goes when fees are turned off.
 *
 * `currency`: what the amounts of money are in (see `feeCurrency`). A new
 * workspace currency does not change it, and fees cannot be turned on without it.
 */
function trackLateFeeTerms(before: Settings, after: Settings, patch: SettingsPatch, now: number): Settings {
  const was = before.dunning.lateFee;
  const change = patch.dunning?.lateFee ?? {};
  const lateFee = { ...after.dunning.lateFee };
  delete lateFee.appliesFrom;
  delete lateFee.currency;
  if (lateFee.maxTotal == null) delete lateFee.maxTotal;
  const wasOn = lateFeesOn(was);
  const today = workspaceCurrency(after);
  const { currency } = feeCurrency(was, change, today);
  if (namesMoney(lateFee) && currency !== undefined) lateFee.currency = currency;
  // Fees start only when a save switches them from off to on. Sending back the
  // `enabled: true` a read showed (paused terms, a restored workspace) is no switch.
  if (lateFee.enabled && (wasOn || (change.enabled === true && !was.enabled))) {
    // A plain percentage is in no currency; the field then only says that fees are on.
    if (!namesMoney(lateFee)) lateFee.currency = today;
    const changed = !wasOn || (after.dunning.enabled && !before.dunning.enabled)
      || LATE_FEE_TERMS.some((term) => (was[term] ?? undefined) !== lateFee[term]) || (namesMoney(lateFee) && was.currency !== lateFee.currency);
    lateFee.appliesFrom = changed ? now : was.appliesFrom;
  }
  // Fees on again: a restore is no longer why they are off.
  const { restoredAt, ...rest } = after;
  return { ...(lateFeesOn(lateFee) ? rest : { ...rest, ...(restoredAt === undefined ? {} : { restoredAt }) }), dunning: { ...after.dunning, lateFee } } as Settings;
}

export const workspaceCurrency = (settings: Settings) => (settings.invoice.defaultCurrency || "USD").toUpperCase();

/**
 * For restored settings: late fees are off, so that whoever restores them turns
 * them on again, seeing the terms. Off, not paused: a client that reads the
 * settings and writes them back then sends `enabled: false`.
 */
export function pauseLateFees(settings: Settings, now = Date.now()): Settings {
  const lateFee = { ...settings.dunning.lateFee, enabled: false };
  delete lateFee.appliesFrom; // `currency` stays: the amounts are still in it
  // Say why they are off, if the restore is what turned them off.
  const why = settings.dunning.lateFee.enabled ? { restoredAt: now } : {};
  return { ...settings, ...why, dunning: { ...settings.dunning, lateFee } };
}

/** The sentence that says late fees are off because of a restore, or undefined. */
export function restoredNotice(settings: Settings): string | undefined {
  if (settings.restoredAt === undefined || settings.dunning.lateFee.enabled) return undefined;
  return `Late fees were turned off when this workspace was restored from a backup on ${new Date(settings.restoredAt).toISOString().slice(0, 10)}. Check the terms, then turn them on again if you want them.`;
}

/** A settings change that is refused, with a message safe to show a customer. 409: the settings changed since they were read. */
export class SettingsRuleError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) {
    super(message);
  }
}

/** Key order does not matter; the content does. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The revision of a set of settings: the first 64 bits of a SHA-256 of their
 * content, so nothing extra is stored. A read returns it; a save that sends it
 * back is refused if the settings changed since.
 *
 * Web Crypto's `crypto.subtle.digest` is the one hash every runtime this code
 * runs in already has: Node, the Convex runtime (which lists SubtleCrypto and
 * TextEncoder), and browsers, which offer it on https and localhost only.
 */
export async function settingsRevision(settings: Settings): Promise<string> {
  const content = Object.fromEntries(Object.entries(normalizeSettings(settings)).filter(([key]) => !REPLY_ONLY.has(key)));
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Saving late-fee settings needs a secure connection (https or localhost) in this browser.");
  const digest = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(canonical(content))));
  return Array.from(digest.subarray(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const FEE_TERMS = ["type", "amount", "graceDays", "recurring", "maxTotal"] as const;
/**
 * Whether a save changes what late fees charge. The currency counts only when
 * the terms name an amount of money: for a plain percentage the server rewrites
 * it to the default currency on every save, and it changes nothing a run charges.
 */
const changesTerms = (was: LateFeePolicy, now: LateFeePolicy) =>
  FEE_TERMS.some((term) => (was[term] ?? undefined) !== (now[term] ?? undefined))
  || ((namesMoney(was) || namesMoney(now)) && was.currency !== now.currency);

/**
 * Why a save must be refused for its revision, or undefined. A save that names
 * a revision is refused when the settings have changed since. One that names
 * none still works, unless it is a point where money can start or change: it
 * turns late fees on, changes the terms of fees that are on, or turns reminders
 * on while fees are on. Those need a fresh read, because a client writing back
 * what it read earlier would otherwise undo what the customer did since.
 *
 * "On" is the late-fee setting alone, not whether reminders are running: fees
 * written back while reminders are off would start charging the day the
 * customer turns reminders on, for terms the customer had turned off or lowered.
 */
async function revisionProblem(current: Settings, next: Settings, revision: string | undefined): Promise<string | undefined> {
  if (revision !== undefined && revision !== await settingsRevision(current)) {
    return "These settings changed since you read them. Nothing was saved. Read them again, check the late-fee terms with the customer if they matter, and send the change with the new revision.";
  }
  if (revision !== undefined || !lateFeesOn(next.dunning.lateFee)) return undefined;
  const starts = !lateFeesOn(current.dunning.lateFee);
  const changes = !starts && changesTerms(current.dunning.lateFee, next.dunning.lateFee);
  const reminders = !starts && next.dunning.enabled && !current.dunning.enabled;
  if (!starts && !changes && !reminders) return undefined;
  const what = starts ? "turns late fees on" : changes ? "changes the terms of late fees that are on" : "turns reminders on while late fees are on, which starts charging them";
  return `This change ${what}, so it must say which settings it is based on. Nothing was saved. Read the settings, then send this change again with "revision" set to the revision that read returned. Older local "tally mcp" servers and "tally onboarding" cannot send one: use the settings page, the hosted Tallyhand MCP, or "tally settings set --patch" with the revision from "tally settings show --json".`;
}

/**
 * Why a late-fee change must be refused, or undefined. The type says what the
 * amount means and the currency what it is worth, so they are one decision:
 * 2,000 rupees must not become 2,000 percent, or 2,000 dollars, because only one
 * of them was changed. Turning fees off is never refused for its amounts.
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
  if (change.enabled === false) return undefined;

  const today = workspaceCurrency({ ...current, invoice: { ...current.invoice, ...patch.invoice } });
  const { currency, problem } = feeCurrency(was, change, today);
  if (problem) return problem;
  const after = termsAfter(was, change);
  if (change.enabled === true && !was.enabled && namesMoney(after) && currency !== today) {
    const entered = namesMoney(was) ? was.currency : undefined;
    return `${entered ? `Your late-fee amounts were entered in ${entered}, and your default currency is now ${today}.` : "The currency your late-fee amounts were entered in is not recorded."} Ask the customer what the late-fee amounts are in ${today}; do not send the numbers shown here again unless the customer confirms them in ${today}. Then send "enabled":true together with ${askFor(after, today)}.`;
  }
  return undefined;
}

/**
 * Apply a settings patch: only the fields it names change, however deeply they
 * are nested. Lists are replaced whole. Throws `SettingsRuleError` for a change
 * that must not be stored. It does not check the revision: a save does that, in
 * `saveSettings`.
 */
export function mergeSettings(current: Settings, given: SettingsPatch, now = Date.now()): Settings {
  const patch = { ...given };
  delete patch.revision; // a save checks it; see saveSettings
  const problem = lateFeeProblem(current, patch);
  if (problem) throw new SettingsRuleError(problem);
  const merged = normalizeSettings({
    ...(mergeGroup(current as unknown as Group, patch as Group) as unknown as Settings),
    id: "singleton",
  });
  return trackLateFeeTerms(current, merged, patch, now);
}

/**
 * The settings a save leads to, checked against its revision. Every storage
 * backend saves through this, with `current` read in the same transaction as
 * the write, so that changing one setting cannot reset its neighbours on some
 * of them and a save based on an old read is refused everywhere.
 */
export async function saveSettings(current: Settings, given: SettingsPatch, now = Date.now()): Promise<Settings> {
  const next = mergeSettings(current, given, now);
  const stale = await revisionProblem(current, next, given.revision);
  if (stale) throw new SettingsRuleError(stale, 409);
  return next;
}

/** Whether a settings change would be refused, without saving it: the refusal, or undefined. */
export async function settingsChangeProblem(current: Settings, patch: SettingsPatch): Promise<{ status: 400 | 409; message: string } | undefined> {
  try { await saveSettings(current, patch); return undefined; }
  catch (error) {
    if (error instanceof SettingsRuleError) return { status: error.status, message: error.message };
    throw error;
  }
}

/** What a preview of a settings change must point out: that clients will be charged, and how much. */
export function lateFeeWarnings(current: Settings, patch: SettingsPatch): string[] {
  const unsaved = -1; // stands for the moment of saving
  const { dunning } = mergeSettings(current, patch, unsaved);
  const { currency } = dunning.lateFee;
  const was = current.dunning.lateFee;
  if (patch.dunning?.lateFee?.enabled === true && was.enabled && !lateFeesOn(was)) {
    return ["Late fees are paused, and sending enabled: true again does not turn them on. To turn them on, send enabled: false, then enabled: true with the terms the customer chose."];
  }
  if (!dunning.enabled || dunning.lateFee.appliesFrom !== unsaved || currency === undefined) return [];
  const wasOn = current.dunning.enabled && lateFeesOn(current.dunning.lateFee);
  return [`Saving this ${wasOn ? "changes your late fees" : "turns late fees on"}. ${describeLateFee(dunning.lateFee, currency)} Only fees that fall due after you save are charged.`];
}
