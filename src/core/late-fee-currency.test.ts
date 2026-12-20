/** No sequence of saves may lead to a late fee in a currency its number was never chosen in. */
import { expect, it } from "vitest";
import { lateFeesOn, type LateFeePolicy } from "./dunning";
import { DEFAULT_SETTINGS } from "./entities";
import { mergeSettings, workspaceCurrency } from "./settings";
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

it("never charges an amount in a currency nobody chose it in", () => {
  const rnd = randomFrom(7), pick = <T,>(from: T[]) => from[rnd(from.length)];
  let charging = 0;
  for (let run = 0; run < 5000; run++) {
    let settings = DEFAULT_SETTINGS;
    const chosen: Partial<Record<(typeof KEYS)[number], Set<string>>> = {}, saves: SettingsPatch[] = [];
    for (let step = 0; step < 9; step++) {
      const was = settings.dunning.lateFee;
      const lateFee: NonNullable<NonNullable<SettingsPatch["dunning"]>["lateFee"]> = {
        ...(rnd(2) ? { enabled: rnd(3) > 0 } : {}), ...(rnd(3) ? {} : { type: pick(["flat", "percent"] as const) }),
        ...(rnd(2) ? { amount: pick([5, 20, 40, was.amount]) } : {}), ...(rnd(4) ? {} : { maxTotal: pick([null, 30, 50, was.maxTotal ?? null]) }),
        ...(rnd(3) ? {} : { currency: pick(["USD", "INR", "EUR"]) }), ...(rnd(4) ? {} : { graceDays: rnd(9) }),
      };
      const patch: SettingsPatch = { dunning: { lateFee }, ...(rnd(3) ? {} : { invoice: { defaultCurrency: pick(["USD", "INR", "EUR"]) } }) };
      let next;
      try { next = mergeSettings(settings, patch, step); }
      catch (error) {
        // Turning fees off, and terms that are not money, can always be saved.
        const fields = Object.keys(lateFee);
        expect(fields.every((f) => f === "graceDays") || (lateFee.enabled === false && fields.length === 1), `${error}`).toBe(false);
        continue;
      }
      saves.push(patch);
      const terms = next.dunning.lateFee;
      for (const key of KEYS) {
        if (!names(terms, key)) delete chosen[key];
        else if (!names(was, key) || was[key] !== terms[key]) chosen[key] = new Set([lateFee.currency ?? workspaceCurrency(next)]);
        else if (lateFee[key] !== undefined && lateFee.currency) chosen[key]!.add(lateFee.currency);
        if (!lateFeesOn(terms) || !names(terms, key)) continue;
        charging++;
        expect(chosen[key]!.has(terms.currency!), JSON.stringify([...saves, terms])).toBe(true);
      }
      settings = next;
    }
  }
  expect(charging).toBeGreaterThan(5000); // the search reaches fees that are on
});
