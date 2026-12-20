/**
 * The only place money is calculated from time, expenses, lines and tax.
 * The web app, the API, both recurring schedulers and the CLI all call it.
 * The CLI bundles this file, so keep its imports relative and type-only.
 *
 * Arithmetic is exact (integers, via the decimal digits of each input), so
 * a half cent always rounds up instead of depending on binary floating point.
 */
import type { Client, Expense, InvoiceLineItem, Project, Task } from "./entities";
import { calendarMoment } from "./datetime";
import { resolveRate, type RateCard } from "./rate-cards";

/**
 * THE TIME ROUNDING RULE. Bill the exact seconds worked and round half up to
 * a cent once, on the finished invoice line. `incrementSeconds` optionally
 * rounds the time itself to the nearest increment first (half up; 360 = tenths
 * of an hour); 0 means off.
 *
 * Entries still store whole minutes, so callers pass minutes × 60 for now.
 */
export const TIME_BILLING_RULE = { incrementSeconds: 0 } as const;

const ZERO = BigInt(0), TWO = BigInt(2), TEN = BigInt(10);
const SECONDS_PER_HOUR = 3600;
/** Enough decimals for a whole second (0.00028 h) to survive in `quantity`. */
const HOUR_DECIMALS = 4;

interface Exact { units: bigint; scale: number }

/** The exact decimal a number prints as: 1.005 is 1005 / 10^3. */
function exact(n: number): Exact {
  if (!Number.isFinite(n)) throw new Error("Amounts must be finite numbers");
  const [mantissa, exponent = "0"] = String(n).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const units = BigInt(whole + fraction), scale = fraction.length - Number(exponent);
  return scale >= 0 ? { units, scale } : { units: units * TEN ** BigInt(-scale), scale: 0 };
}

/** Round n/d half up (away from zero for a negative amount). `d` is positive. */
function divideHalfUp(n: bigint, d: bigint): bigint {
  const size = n < ZERO ? -n : n;
  const rounded = (TWO * size + d) / (TWO * d);
  return n < ZERO ? -rounded : rounded;
}

/** Multiply the factors, divide, and round once to `decimals` places. */
function product(factors: number[], divisor = 1, decimals = 2): number {
  let units = TEN ** BigInt(decimals), scale = 0;
  for (const factor of factors) {
    const part = exact(factor);
    units *= part.units;
    scale += part.scale;
  }
  return Number(divideHalfUp(units, BigInt(divisor) * TEN ** BigInt(scale))) / 10 ** decimals;
}

/** Add amounts of money, each taken to the cent. */
export function sumMoney(amounts: number[]): number {
  return Number(amounts.reduce((sum, amount) => {
    const { units, scale } = exact(amount);
    return sum + divideHalfUp(units * BigInt(100), TEN ** BigInt(scale));
  }, ZERO)) / 100;
}

export interface TimePrice { seconds: number; hours: number; amount: number }

/** Price `seconds` of work at `hourlyRate`. */
export function priceTime(
  seconds: number,
  hourlyRate: number,
  incrementSeconds: number = TIME_BILLING_RULE.incrementSeconds,
): TimePrice {
  let billed = Math.max(0, Math.round(seconds));
  if (incrementSeconds > 0) billed = Number(divideHalfUp(BigInt(billed), BigInt(incrementSeconds))) * incrementSeconds;
  return {
    seconds: billed,
    hours: product([billed], SECONDS_PER_HOUR, HOUR_DECIMALS),
    amount: product([billed, hourlyRate], SECONDS_PER_HOUR),
  };
}

/** Price an expense: cost × quantity, plus `markupPercent` on top. */
export function priceExpense(cost: number, quantity = 1, markupPercent = 0): number {
  const { units, scale } = exact(markupPercent);
  // (100 + markup) / 100, kept exact: never 100 + markup in floating point.
  const factor = { units: units + BigInt(100) * TEN ** BigInt(scale), scale: scale + 2 };
  const a = exact(cost), b = exact(quantity);
  return Number(divideHalfUp(a.units * b.units * factor.units * BigInt(100), TEN ** BigInt(a.scale + b.scale + factor.scale))) / 100;
}

/** Price any other line: quantity × rate. */
export const priceQuantity = (quantity: number, rate: number): number => product([quantity, rate]);

type PricedLine = Pick<InvoiceLineItem, "quantity" | "rate" | "sourceType" | "markupPercent">;

/** Price a stored or typed invoice line by what it bills. */
export function priceLine(line: PricedLine): number {
  if (line.sourceType === "expense") return priceExpense(line.rate, line.quantity, line.markupPercent);
  // Hours on a line are shown rounded; recover the whole seconds they stand for.
  if (line.sourceType === "task") return product([Math.round(line.quantity * SECONDS_PER_HOUR), line.rate], SECONDS_PER_HOUR);
  return priceQuantity(line.quantity, line.rate);
}

/** Tax on one line, rounded to the cent on that line. */
export const priceTax = (amount: number, taxRatePercent: number | undefined): number =>
  taxRatePercent ? product([amount, taxRatePercent], 100) : 0;

/** Subtotal, tax (rounded per line, then added) and total. */
export function priceTotals(lines: { amount: number; taxRate?: number }[]): { subtotal: number; taxTotal: number; total: number } {
  const subtotal = sumMoney(lines.map((line) => line.amount));
  const taxTotal = sumMoney(lines.map((line) => priceTax(line.amount, line.taxRate)));
  return { subtotal, taxTotal, total: sumMoney([subtotal, taxTotal]) };
}

// -- rates and lines for tracked work ----------------------------------------

type RateProject = Pick<Project, "id" | "clientId" | "rateOverride">;
type RateClient = Pick<Client, "id" | "defaultRate">;
type PricedTask = Pick<Task, "id" | "name" | "startAt" | "durationMinutes"> & { tags?: string[]; createdAt?: number };

/**
 * The hourly rate for a time entry (precedence: see `rate-cards.ts`). Card
 * lines match the entry's tags in order, then its name.
 */
export function hourlyRateFor(
  task: Pick<PricedTask, "name" | "startAt" | "tags" | "createdAt">,
  project: RateProject | undefined,
  client: RateClient | undefined,
  rateCards: RateCard[] = [],
): number {
  const clientId = project?.clientId ?? client?.id;
  if (!clientId) return project?.rateOverride ?? client?.defaultRate ?? 0;
  return resolveRate(rateCards, {
    clientId,
    projectId: project?.id,
    lineLabels: [...(task.tags ?? []), task.name],
    projectRateOverride: project?.rateOverride,
    clientDefaultRate: client?.defaultRate,
  }, calendarMoment(task.startAt, task.createdAt)) ?? 0;
}

/** Price one time entry at its resolved rate. */
export const priceTask = (task: PricedTask, project?: RateProject, client?: RateClient, rateCards?: RateCard[]) => {
  const rate = hourlyRateFor(task, project, client, rateCards);
  return { rate, ...priceTime((task.durationMinutes ?? 0) * 60, rate) };
};

export function taskLine(task: PricedTask, project?: RateProject, client?: RateClient, rateCards?: RateCard[]) {
  const { hours, rate, amount } = priceTask(task, project, client, rateCards);
  return { description: task.name, quantity: hours, rate, amount, sourceType: "task" as const, sourceId: task.id };
}

export function expenseLine(expense: Pick<Expense, "id" | "amount" | "category" | "note">, markupPercent?: number) {
  return {
    description: expense.note ? `${expense.category} — ${expense.note}` : expense.category,
    quantity: 1,
    rate: expense.amount,
    amount: priceExpense(expense.amount, 1, markupPercent),
    sourceType: "expense" as const,
    sourceId: expense.id,
    ...(markupPercent ? { markupPercent } : {}),
  };
}
