/**
 * Email-link sign-in, end to end through the route handlers.
 *
 * The SQL runs for real on an in-memory SQLite database holding the two tables
 * from drizzle/0001_init.sql. Every query first yields to the event loop, the
 * way a network round trip does, so simultaneous requests interleave between
 * statements. (Postgres itself is not available to the test suite.)
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBuiltinPoolForTests, verifyBuiltinSession } from "@/lib/auth/builtin";
import { resetRateLimitsForTests } from "@/lib/share/rate-limit";
import { POST as requestLink } from "./request/route";
import * as verifyRoute from "./verify/route";

const state = vi.hoisted(() => ({ db: null as unknown, error: null as Error | null }));
vi.mock("pg", () => ({
  Pool: class {
    async query(text: string, params: never[] = []) {
      await new Promise((resolve) => setImmediate(resolve));
      if (state.error) throw state.error;
      // $1, $2 … become SQLite's numbered ?1, ?2 …
      const rows = (state.db as DatabaseSync).prepare(text.replace(/\$(\d+)/g, "?$1")).all(...params);
      return { rows, rowCount: rows.length };
    }
  },
}));

const SECRET = "b".repeat(40);
const ORIGIN = "https://tally.example.test";
let links: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  vi.stubEnv("TALLY_AUTH", "builtin");
  vi.stubEnv("DATABASE_URL", "postgres://dummy");
  vi.stubEnv("BUILTIN_AUTH_SECRET", SECRET);
  vi.stubEnv("APP_BASE_URL", ORIGIN);
  vi.stubEnv("SMTP_HOST", "");
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE builtin_users (id text PRIMARY KEY, email text NOT NULL UNIQUE, name text, role text NOT NULL, disabled boolean NOT NULL DEFAULT false, created_at bigint NOT NULL, updated_at bigint NOT NULL);
    CREATE TABLE builtin_login_tokens (id text PRIMARY KEY, user_id text NOT NULL REFERENCES builtin_users(id), token_hash text NOT NULL UNIQUE, expires_at bigint NOT NULL, used_at bigint, created_at bigint NOT NULL);
    INSERT INTO builtin_users VALUES ('usr_owner', 'owner@example.test', NULL, 'admin', false, 1, 1), ('usr_off', 'disabled@example.test', NULL, 'member', true, 1, 1);
  `);
  state.db = db;
  state.error = null;
  resetBuiltinPoolForTests();
  resetRateLimitsForTests();
  links = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { links.push(String(line).split(": ").pop()!); });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const send = (body: unknown) =>
  requestLink(new Request(`${ORIGIN}/api/auth/builtin/request`, { method: "POST", body: JSON.stringify(body) }));
async function settle(pending: Promise<Response>): Promise<Response> {
  let done = false;
  void pending.finally(() => { done = true; });
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(250);
  }
  return pending;
}
/** A fresh login link for the owner, as printed to the server log. */
async function freshLink(): Promise<string> {
  await settle(send({ email: "owner@example.test" }));
  return links.at(-1)!;
}
const open = (url: string, next?: string) =>
  verifyRoute.GET(new Request(next === undefined ? url : `${url}&next=${encodeURIComponent(next)}`));
const sessionOf = (response: Response) => {
  const value = /tally_session=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1];
  return value ? verifyBuiltinSession(value, SECRET) : null;
};

describe("opening a login link", () => {
  it("signs the owner in and continues to a page on this site", async () => {
    const response = await open(await freshLink(), "/invoices?status=sent");
    expect(response.headers.get("location")).toBe(`${ORIGIN}/invoices?status=sent`);
    expect(sessionOf(response)).toBe("usr_owner");
  });

  it.each([
    "//evil.example", "/\\evil.example", "\\\\evil.example", "/\\/evil.example", "https://evil.example", "/%2fevil.example",
    "/%5cevil.example", "/\t/evil.example", "/.//evil.example", "/..//evil.example", "/%2e//evil.example", "javascript:alert(1)", "evil.example", "",
  ])("lands on / for next=%j", async (next) => {
    const response = await open(await freshLink(), next);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/`);
    expect(sessionOf(response)).toBe("usr_owner");
  });

  it("gives two simultaneous uses of one link a single session", async () => {
    const link = await freshLink();
    const responses = await Promise.all([open(link), open(link)]);
    expect(responses.map(sessionOf).filter(Boolean)).toEqual(["usr_owner"]);
    expect(responses.map((r) => r.status).sort()).toEqual([307, 400]);
  });

  it("refuses a link that was used, has expired, or belongs to a disabled user", async () => {
    const used = await freshLink();
    await open(used);
    expect((await open(used)).status).toBe(400);

    const expired = await freshLink();
    (state.db as DatabaseSync).exec(`UPDATE builtin_login_tokens SET expires_at = ${Date.now() - 1}`);
    expect((await open(expired)).status).toBe(400);

    const disabled = await freshLink();
    (state.db as DatabaseSync).exec("UPDATE builtin_users SET disabled = true");
    const response = await open(disabled);
    expect(response.status).toBe(400);
    expect(sessionOf(response)).toBeNull();
  });

  it("hides database errors, and keeps the link usable when the server is misconfigured", async () => {
    const link = await freshLink();
    vi.stubEnv("BUILTIN_AUTH_SECRET", "");
    expect((await open(link)).status).toBe(503);
    vi.stubEnv("BUILTIN_AUTH_SECRET", SECRET);
    state.error = new Error('relation "builtin_login_tokens" does not exist at db.internal');
    const failed = await open(link);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toMatch(/relation|db\.internal/);
    state.error = null;
    expect(sessionOf(await open(link))).toBe("usr_owner");
  });

  it("reads the sign-in mode per request instead of freezing it at build time", () => {
    expect(verifyRoute.dynamic).toBe("force-dynamic");
  });
});

describe("requesting a login link", () => {
  it.each([["printed to the log", ""], ["emailed", "127.0.0.1"]])("answers known, unknown and disabled addresses identically when links are %s", async (_label, host) => {
    vi.stubEnv("SMTP_HOST", host);
    vi.stubEnv("SMTP_PORT", "1"); // nothing listens: delivery fails for the real account only
    const replies = [];
    for (const email of ["owner@example.test", "stranger@example.test", "disabled@example.test"]) {
      const response = await settle(send({ email }));
      replies.push({ status: response.status, body: await response.text() });
    }
    expect(replies[0].status).toBe(200);
    expect(replies[1]).toEqual(replies[0]);
    expect(replies[2]).toEqual(replies[0]);
    expect(links).toHaveLength(1);
    expect(replies[0].body).not.toContain("token=");
  });

  it("makes an unknown address wait as long as a known one", async () => {
    let done = false;
    const pending = send({ email: "stranger@example.test" }).finally(() => { done = true; });
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    await settle(pending);
  });

  it("never returns database or configuration text", async () => {
    state.error = new Error('password authentication failed for user "tallyhand" at db.internal');
    const database = await settle(send({ email: "owner@example.test" }));
    state.error = null;
    vi.stubEnv("APP_BASE_URL", "");
    const config = await settle(send({ email: "owner@example.test" }));
    for (const response of [database, config]) {
      expect(response.status).toBe(503);
      expect(await response.text()).not.toMatch(/password|db\.internal|APP_BASE_URL|TALLY_AUTH/);
    }
  });

  it("still makes the first user of an empty server its admin", async () => {
    (state.db as DatabaseSync).exec("DELETE FROM builtin_users");
    await settle(send({ email: " First@Example.test " }));
    expect((state.db as DatabaseSync).prepare("SELECT email, role FROM builtin_users").all()).toEqual([{ email: "first@example.test", role: "admin" }]);
    expect(sessionOf(await open(links[0]))).toMatch(/^usr_/);
  });

  it("rejects input that is not an email address", async () => {
    expect((await send({ email: "nope" })).status).toBe(400);
    expect((await send({})).status).toBe(400);
  });
});
