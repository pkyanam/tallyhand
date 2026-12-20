/**
 * Random sequences of saves, restores and read-then-write-backs. Two properties,
 * checked against what was sent, not against how the server decides:
 * - no fee is charged in a currency its number was never chosen in;
 * - writing back what a read returned, to change something else, never turns fees on;
 * - a save based on a read that is no longer current never turns fees on;
 *   "on" means set to charge, whether or not reminders are running yet, and a
 *   save that turns reminders on while fees are set starts them too.
 */
import { expect, it } from "vitest";
import { lateFeesOn, type LateFeePolicy } from "./dunning";
import { DEFAULT_SETTINGS, type Settings } from "./entities";
import { pauseLateFees, saveSettings, settingsRevision, workspaceCurrency } from "./settings";
import type { SettingsPatch } from "./storage";

/** Small repeatable generator, so a failure can be run again. */
function randomFrom(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}
const KEYS = ["amount", "maxTotal"] as const;
const names = (terms: LateFeePolicy, key: (typeof KEYS)[number]) => (key === "amount" ? terms.type === "flat" : terms.maxTotal !== undefined);
type Chosen = Partial<Record<(typeof KEYS)[number], Set<string>>>;

/** Where a workspace may start: new, or terms an earlier version stored (on, nothing recorded). */
const starts = (rnd: (n: number) => number): Settings => {
  if (rnd(3)) return DEFAULT_SETTINGS;
  const lateFee = { enabled: true, type: rnd(2) ? "flat" : "percent", amount: [10, 25][rnd(2)], graceDays: 5, recurring: "once" } as LateFeePolicy;
  return { ...DEFAULT_SETTINGS, dunning: { ...DEFAULT_SETTINGS.dunning, lateFee } };
};

it("never charges an amount in a currency nobody chose it in, nor starts fees nobody switched on", async () => {
  const rnd = randomFrom(7), pick = <T,>(from: T[]) => from[rnd(from.length)];
  let charging = 0, writeBacks = 0, restores = 0, reminders = 0;
  for (let run = 0; run < 5000; run++) {
    let settings = starts(rnd);
    // Numbers stored by an earlier version were chosen in no currency anyone recorded.
    const chosen: Chosen = {}, saves: unknown[] = [settings.dunning.lateFee];
    // Every state so far, as a client could have read it: the settings and their revision.
    const reads: Array<{ settings: Settings; revision: string }> = [];
    for (let step = 0; step < 9; step++) {
      reads.push({ settings, revision: await settingsRevision(settings) });
      const was = settings.dunning.lateFee, kind = rnd(7);
      // Which read this save is based on: usually the current one, sometimes an older one.
      const read = rnd(4) ? reads[reads.length - 1] : reads[rnd(reads.length)];
      const stale = read.revision !== reads[reads.length - 1].revision;
      // Whether the client sends the revision it read.
      const revision = rnd(5) ? { revision: read.revision } : {};
      if (kind === 0) { // a backup restored
        settings = pauseLateFees(settings); saves.push("restore"); restores++;
        continue;
      }
      let patch: SettingsPatch, writeBack = false;
      if (kind === 6) { // reminders on or off, by the customer or a script
        const enabled = rnd(2) > 0;
        reminders++;
        try { settings = await saveSettings(settings, { ...revision, dunning: { enabled } }, step); }
        catch {
          // Refused only for an old revision, or for starting reminders while fees are set without one.
          expect((stale && "revision" in revision) || (enabled && !settings.dunning.enabled && lateFeesOn(was) && !("revision" in revision))).toBe(true);
          continue;
        }
        if (stale && enabled) expect(lateFeesOn(was) && !read.settings.dunning.enabled && settings.dunning.enabled, "an old read turned reminders on over fees").toBe(false);
        saves.push({ dunning: { enabled } });
        continue;
      }
      if (kind === 1) { // a script reads the settings and writes the group back, to change the reminder days
        const lateFee = { ...read.settings.dunning.lateFee } as Record<string, unknown>;
        delete lateFee.appliesFrom; // the API refuses it
        patch = { ...revision, dunning: { ...read.settings.dunning, lateFee, reminderDays: [rnd(20) + 1] } as SettingsPatch["dunning"] };
        writeBack = true; writeBacks++;
      } else {
        const lateFee: NonNullable<NonNullable<SettingsPatch["dunning"]>["lateFee"]> = {
          ...(rnd(2) ? { enabled: rnd(3) > 0 } : {}), ...(rnd(3) ? {} : { type: pick(["flat", "percent"] as const) }),
          ...(rnd(2) ? { amount: pick([5, 20, 40, was.amount]) } : {}), ...(rnd(4) ? {} : { maxTotal: pick([null, 30, 50, was.maxTotal ?? null]) }),
          ...(rnd(3) ? {} : { currency: pick(["USD", "INR", "EUR"]) }), ...(rnd(4) ? {} : { graceDays: rnd(9) }),
        };
        patch = { ...revision, dunning: { lateFee }, ...(rnd(3) ? {} : { invoice: { defaultCurrency: pick(["USD", "INR", "EUR"]) } }) };
      }
      const lateFee = patch.dunning?.lateFee ?? {};
      let next;
      try { next = await saveSettings(settings, patch, step); }
      catch (error) {
        // Turning fees off, and terms that are not money, can always be saved.
        const fields = Object.keys(lateFee);
        // ...unless the client named a revision that is no longer current, or changed
        // the grace days of fees being charged without saying which read it was based on.
        const feesOn = lateFeesOn(was);
        const graceOnly = fields.every((f) => f === "graceDays") && !(feesOn && !("revision" in revision));
        expect(!writeBack && !(stale && "revision" in revision) && (graceOnly || (lateFee.enabled === false && fields.length === 1)), `${error}`).toBe(false);
        continue;
      }
      saves.push(patch);
      const terms = next.dunning.lateFee;
      // Set to charge where they were not, or charging where they were only set.
      const started = (lateFeesOn(terms) && !lateFeesOn(was)) || (lateFeesOn(terms) && next.dunning.enabled && !settings.dunning.enabled);
      if (writeBack) expect(started && !lateFeesOn(was), `write-back turned fees on: ${JSON.stringify(saves)}`).toBe(false);
      if (stale) expect(started, `a save based on an old read turned fees on: ${JSON.stringify(saves)}`).toBe(false);
      for (const key of KEYS) {
        if (!names(terms, key)) delete chosen[key];
        else if (!names(was, key) || was[key] !== terms[key]) chosen[key] = new Set([lateFee.currency ?? workspaceCurrency(next)]);
        else if (lateFee[key] !== undefined && lateFee.currency && !writeBack) (chosen[key] ??= new Set()).add(lateFee.currency);
        if (!lateFeesOn(terms) || !names(terms, key)) continue;
        charging++;
        expect(chosen[key]?.has(terms.currency!), JSON.stringify([...saves, terms])).toBe(true);
      }
      settings = next;
    }
  }
  // The search reaches each kind of step often.
  expect([charging > 1500, writeBacks > 5000, restores > 5000, reminders > 5000], JSON.stringify({ charging, writeBacks, restores, reminders })).toEqual([true, true, true, true]);
}, 60_000); // 45,000 saves, each hashing the settings
