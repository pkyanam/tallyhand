import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getClient = vi.hoisted(() => vi.fn());
vi.mock("@/server/provider", () => ({ getServerProviderForUser: () => ({ getClient }), getServerProvider: () => ({}) }));
vi.mock("@/lib/auth/session", () => ({ tryResolveSyncUserId: async () => null }));

/** A fresh server process: the last storage check is remembered in module state. */
async function load() {
  vi.resetModules();
  return import("./route");
}
beforeEach(() => {
  getClient.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("TALLY_STORAGE", "postgres");
  vi.stubEnv("TALLY_AUTH", "none");
  vi.stubEnv("DATABASE_URL", "postgres://dummy");
  vi.stubEnv("TALLY_SHARE_SECRET", "s".repeat(40));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("GET /api/health", () => {
  it("reports the running configuration, uncached", async () => {
    const { GET } = await load();
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, storage: "postgres", auth: "none", hosted: true });
  });

  it("answers 503 when the database does not, without describing the error", async () => {
    getClient.mockRejectedValue(new Error("connect ECONNREFUSED db.internal:5432"));
    const { GET } = await load();
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, problems: ["The postgres database is not answering"] });
  });

  it("answers 503 when the database hangs", async () => {
    vi.useFakeTimers();
    getClient.mockReturnValue(new Promise(() => {}));
    const { GET } = await load();
    const pending = GET();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await pending).status).toBe(503);
  });

  it("asks the database at most once per interval, and notices a later failure", async () => {
    vi.useFakeTimers();
    const { GET } = await load();
    for (let i = 0; i < 5; i++) await GET();
    expect(getClient).toHaveBeenCalledTimes(1);
    getClient.mockRejectedValue(new Error("gone"));
    vi.setSystemTime(Date.now() + 30_000);
    expect((await GET()).status).toBe(503);
  });

  it("still reports configuration problems, and never opens storage in local mode", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const misconfigured = await (await load()).GET();
    expect(misconfigured.status).toBe(503);
    expect((await misconfigured.json()).problems).toEqual(["TALLY_STORAGE=postgres requires DATABASE_URL"]);
    vi.stubEnv("TALLY_STORAGE", "dexie");
    expect((await (await load()).GET()).status).toBe(200);
    expect(getClient).not.toHaveBeenCalled();
  });
});

it("evaluates every health and status route per request, not at build time", async () => {
  const routes = [await load(), await import("../v1/health/route"), await import("../v1/sync/status/route")];
  for (const route of routes) {
    expect(route.dynamic).toBe("force-dynamic");
    expect((await route.GET()).headers.get("cache-control")).toContain("no-store");
  }
});
