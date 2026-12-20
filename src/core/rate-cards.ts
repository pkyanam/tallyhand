/**
 * Rate cards — per-client / per-project rate tables.
 *
 * A rate card pins the rates a client (or one of their projects) is billed
 * at: a default rate plus optional per-activity/per-role lines ("Backend
 * dev → $175/hr"). They price NEW invoice drafts and unbilled estimates; an
 * invoice that already exists keeps the rates written on its lines.
 *
 * `resolveRate` takes the first of these that applies:
 *
 *   1. the project's own rate override
 *   2. a project card line whose label matches the work
 *   3. the newest project card default above zero
 *   4. a client card line whose label matches the work
 *   5. the newest client card default above zero
 *   6. the client's default rate
 *
 * A card applies only when the work STARTED between `effectiveFrom` and
 * `effectiveTo` (both inclusive; no `effectiveTo` = open-ended) and the card
 * is not archived. "Newest" is the latest `effectiveFrom`, then the latest
 * created. Labels match the entry's tags in order, then its name, ignoring
 * case; a matching line on any card in force beats a default in that scope.
 *
 * A default of 0 means the card has no default: work that matches none of its
 * lines is priced as if the card were not there. A line set to 0 does mean 0.
 */
import type { ID, Timestamped } from "./entities";

export interface RateCardLine {
  id: ID;
  /** Activity or role label, e.g. "Backend dev", "Design", "On-call". */
  label: string;
  /** Dollars per hour. */
  rate: number;
}

export interface RateCard extends Timestamped {
  id: ID;
  clientId: ID;
  /** When set, this card applies only to this project. */
  projectId?: ID;
  name: string;
  /** Dollars per hour for work no line matches; 0 means the card sets none. */
  defaultRate: number;
  lines: RateCardLine[];
  /** ms epoch from which the card is effective. */
  effectiveFrom: number;
  /** ms epoch; omitted = no end. */
  effectiveTo?: number;
  archived: boolean;
}

export type RateCardCreateInput = Omit<
  RateCard,
  "id" | "createdAt" | "updatedAt" | "archived"
> & { id?: ID; archived?: boolean; createdAt?: number; updatedAt?: number };

export interface RateResolutionContext {
  clientId: ID;
  projectId?: ID;
  /** Activity/role label to match against card lines. */
  lineLabel?: string;
  /** Labels to try in order, instead of a single `lineLabel`. */
  lineLabels?: string[];
  clientDefaultRate?: number;
  projectRateOverride?: number;
}

function cardIsEffective(card: RateCard, atMs: number): boolean {
  if (card.archived) return false;
  if (card.effectiveFrom > atMs) return false;
  if (card.effectiveTo != null && card.effectiveTo < atMs) return false;
  return true;
}

function matchLine(card: RateCard, label?: string): number | undefined {
  if (!label) return undefined;
  const wanted = label.trim().toLowerCase();
  return card.lines?.find((l) => l.label.trim().toLowerCase() === wanted)?.rate;
}

/**
 * Resolve the hourly rate for a unit of work. Returns undefined when no
 * source provides a rate (caller decides the fallback / error).
 */
export function resolveRate(
  cards: RateCard[],
  ctx: RateResolutionContext,
  atMs: number,
): number | undefined {
  if (ctx.projectRateOverride != null && ctx.projectRateOverride >= 0) {
    return ctx.projectRateOverride;
  }
  const effective = cards.filter((c) => cardIsEffective(c, atMs));
  // Most recently effective card wins within a scope.
  const byRecency = [...effective].sort((a, b) =>
    b.effectiveFrom - a.effectiveFrom || b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  const labels = ctx.lineLabels ?? (ctx.lineLabel ? [ctx.lineLabel] : []);
  const lineRate = (scope: RateCard[]): number | undefined => {
    for (const label of labels) {
      for (const card of scope) {
        const rate = matchLine(card, label);
        if (rate != null) return rate;
      }
    }
    return undefined;
  };
  const defaultRate = (scope: RateCard[]) => scope.find((card) => card.defaultRate > 0)?.defaultRate;
  const projectCards = byRecency.filter(
    (c) => c.clientId === ctx.clientId && c.projectId === ctx.projectId,
  );
  const clientCards = byRecency.filter(
    (c) => c.clientId === ctx.clientId && c.projectId == null,
  );

  if (ctx.projectId) {
    const rate = lineRate(projectCards) ?? defaultRate(projectCards);
    if (rate != null) return rate;
  }
  return lineRate(clientCards) ?? defaultRate(clientCards) ?? ctx.clientDefaultRate;
}

/** Active (effective right now, not archived) cards for a client. */
export function activeRateCards(
  cards: RateCard[],
  clientId: ID,
  atMs: number,
): RateCard[] {
  return cards
    .filter((c) => c.clientId === clientId && cardIsEffective(c, atMs))
    .sort((a, b) => b.effectiveFrom - a.effectiveFrom);
}

// -- calendar days from a date picker (local time) ---------------------------

/** First moment of a "YYYY-MM-DD" day, so a card covers the whole day it starts on. */
export const cardStartOfDay = (date: string): number => new Date(`${date}T00:00:00`).getTime();
/** Last moment of a "YYYY-MM-DD" day, so a card covers the whole day it ends on. */
export const cardEndOfDay = (date: string): number => new Date(`${date}T23:59:59.999`).getTime();
