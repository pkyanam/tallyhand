import { beforeEach, describe, expect, it, vi } from "vitest";
import { RATE_LIMITS, clientAddress, hitRateLimit, resetRateLimitsForTests } from "./rate-limit";

vi.mock("@/lib/share/server-deps", () => ({ getShareDeps: () => { throw new Error("not configured"); } }));
vi.mock("@/lib/auth/builtin", () => ({
  magicLinksAreEmailed: () => true,
  normalizeEmail: (email: string) => email,
  requestMagicLink: async () => {},
}));
import { POST as approve } from "@/app/api/share/approve/route";
import { POST as pay } from "@/app/api/share/pay/route";
import { POST as paymentStatus } from "@/app/api/share/payment-status/route";
import { GET as resolve } from "@/app/api/share/resolve/[token]/route";
import { GET as pdf } from "@/app/share/[token]/pdf/route";
import { POST as requestLink } from "@/app/api/auth/builtin/request/route";

beforeEach(() => { resetRateLimitsForTests(); vi.spyOn(console, "error").mockImplementation(() => {}); });

const call = (address: string, body: unknown = { token: "t" }) =>
  new Request("http://localhost/", { method: "POST", headers: { "x-forwarded-for": address, "Idempotency-Key": "op" }, body: JSON.stringify(body) });
const params = { params: Promise.resolve({ token: "t" }) };

describe("counting", () => {
  it("allows the limit, then refuses until the window ends", () => {
    const { limit, windowMs } = RATE_LIMITS.shareAction;
    for (let i = 0; i < limit; i++) expect(hitRateLimit("shareAction", "a", 1000)).toBe(0);
    expect(hitRateLimit("shareAction", "a", 1000)).toBe(windowMs / 1000);
    expect(hitRateLimit("shareAction", "b", 1000)).toBe(0);
    expect(hitRateLimit("sharePdf", "a", 1000)).toBe(0);
    expect(hitRateLimit("shareAction", "a", 1000 + windowMs)).toBe(0);
  });

  it("keeps a bounded number of counters", () => {
    for (let i = 0; i < 10_050; i++) hitRateLimit("shareView", `key-${i}`, 1000);
    const { __tallyhandRateLimits } = globalThis as unknown as { __tallyhandRateLimits: Map<string, unknown> };
    expect(__tallyhandRateLimits.size).toBe(10_000);
  });

  it("uses the address the nearest proxy added, not one the caller sent", () => {
    expect(clientAddress(new Headers({ "x-forwarded-for": "1.1.1.1, 203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientAddress(new Headers({ "x-real-ip": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientAddress(new Headers())).toBe("unknown");
  });
});

describe("limited routes", () => {
  it.each([
    ["resolve", "shareView", (a: string) => resolve(new Request("http://localhost/", { headers: { "x-forwarded-for": a } }), params)],
    ["pdf", "sharePdf", (a: string) => pdf(new Request("http://localhost/", { headers: { "x-forwarded-for": a } }), params)],
    ["approve", "shareAction", (a: string) => approve(call(a))],
    ["pay", "shareAction", (a: string) => pay(call(a, {}))],
    ["payment-status", "paymentStatus", (a: string) => paymentStatus(call(a))],
  ] as const)("%s answers 429 with Retry-After past its limit", async (_name, limit, hit) => {
    for (let i = 0; i < RATE_LIMITS[limit].limit; i++) expect((await hit("198.51.100.1")).status).not.toBe(429);
    const refused = await hit("198.51.100.1");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await hit("198.51.100.2")).status).not.toBe(429);
  });

  it("limits payments per link even when the caller changes address", async () => {
    const statuses = [];
    for (let i = 0; i <= RATE_LIMITS.shareAction.limit; i++) statuses.push((await pay(call(`198.51.100.${i}`))).status);
    expect(statuses.slice(0, -1)).not.toContain(429);
    expect(statuses.at(-1)).toBe(429);
  });

  it("limits sign-in links per email even when the caller changes address", async () => {
    vi.stubEnv("TALLY_AUTH", "builtin");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const ask = async (address: string, email: string) => {
      const pending = requestLink(call(address, { email }));
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(1000);
      return (await pending).status;
    };
    try {
      const { limit } = RATE_LIMITS.signInPerEmail;
      for (let i = 0; i < limit; i++) expect(await ask(`198.51.100.${i}`, "a@example.test")).toBe(200);
      expect(await ask("198.51.100.99", "a@example.test")).toBe(429);
      expect(await ask("198.51.100.99", "b@example.test")).toBe(200);
    } finally { vi.useRealTimers(); vi.unstubAllEnvs(); }
  });
});
