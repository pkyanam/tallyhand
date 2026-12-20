/**
 * Basic in-process rate limits for the public share, payment and sign-in
 * routes. Counters live in this process's memory, which has honest limits:
 *
 * - On serverless hosting each running instance counts separately and forgets
 *   when it is recycled, so the real ceiling is (limit x instances). This slows
 *   a casual script, not a distributed attack. Pair it with a rule in the
 *   hosting firewall.
 * - Addresses come from X-Forwarded-For. Behind a proxy that does not set it,
 *   callers can invent an address. Limits that matter are therefore also keyed
 *   by something the caller cannot vary: the email address or the share token.
 */
export interface RateLimit {
  limit: number;
  windowMs: number;
}

const MINUTE = 60_000;

export const RATE_LIMITS = {
  /** Viewing a share link as a page or JSON. */
  shareView: { limit: 60, windowMs: MINUTE },
  /** Rendering a PDF costs far more CPU than a page. */
  sharePdf: { limit: 20, windowMs: MINUTE },
  /** Starting a payment or approving a timesheet. */
  shareAction: { limit: 10, windowMs: MINUTE },
  /** The share page polls this for a few seconds after checkout. */
  paymentStatus: { limit: 60, windowMs: MINUTE },
  signInPerEmail: { limit: 5, windowMs: 15 * MINUTE },
  signInPerAddress: { limit: 20, windowMs: 15 * MINUTE },
} satisfies Record<string, RateLimit>;

/** Bounds memory when a caller cycles through keys. */
const MAX_KEYS = 10_000;

type Counter = { count: number; resetAt: number };
// On globalThis because Next.js bundles pages and route handlers separately,
// and module state would not be shared between them.
const shared = globalThis as { __tallyhandRateLimits?: Map<string, Counter> };
const counters = (shared.__tallyhandRateLimits ??= new Map());

/** Count one request. Returns 0 when allowed, otherwise seconds until the window resets. */
export function hitRateLimit(name: keyof typeof RATE_LIMITS, key: string, now = Date.now()): number {
  const { limit, windowMs } = RATE_LIMITS[name];
  const id = `${name}:${key}`;
  let counter = counters.get(id);
  if (!counter || counter.resetAt <= now) {
    counters.delete(id);
    if (counters.size >= MAX_KEYS) {
      counters.forEach((value, other) => { if (value.resetAt <= now) counters.delete(other); });
      // Still full of live windows: drop the oldest.
      if (counters.size >= MAX_KEYS) counters.delete(counters.keys().next().value as string);
    }
    counter = { count: 0, resetAt: now + windowMs };
    counters.set(id, counter);
  }
  counter.count += 1;
  return counter.count > limit ? Math.max(1, Math.ceil((counter.resetAt - now) / 1000)) : 0;
}

/**
 * The caller's address. The last X-Forwarded-For entry is the one the nearest
 * proxy added; earlier ones are whatever the caller sent.
 */
export function clientAddress(headers: Pick<Headers, "get">): string {
  return headers.get("x-forwarded-for")?.split(",").pop()?.trim() || headers.get("x-real-ip")?.trim() || "unknown";
}

export function tooManyRequests(retryAfterSeconds: number): Response {
  return Response.json(
    { error: "Too many requests. Wait a moment and try again." },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds), "Cache-Control": "no-store" } },
  );
}

/** A 429 response when this request's address is over the limit, else null. */
export function limitByAddress(name: keyof typeof RATE_LIMITS, headers: Pick<Headers, "get">): Response | null {
  const wait = hitRateLimit(name, clientAddress(headers));
  return wait ? tooManyRequests(wait) : null;
}

export function resetRateLimitsForTests(): void {
  counters.clear();
}
