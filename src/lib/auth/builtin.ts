/**
 * Builtin auth for self-hosters (`TALLY_AUTH=builtin`): email magic links.
 *
 * Flow:
 * 1. `POST /api/auth/builtin/request` { email } → look up the user
 *    (first-ever user bootstraps as admin; everyone else must have been
 *    invited by an admin), store a single-use hashed token (15 min expiry),
 *    link via SMTP or — when no SMTP is configured — print it to the server
 *    logs (the standard self-host fallback; the operator forwards it).
 * 2. `GET /api/auth/builtin/verify?token=…` → claims the token in one
 *    statement (so it works once, even for simultaneous requests), sets the `tally_session` cookie: `base64url({uid,exp}).base64url(sig)`,
 *    HMAC-SHA256 over `BUILTIN_AUTH_SECRET`, 30-day expiry.
 * 3. `resolveUserId()` verifies that cookie on every request.
 *
 * User/token rows live in Postgres (`builtin_users`, `builtin_login_tokens`;
 * see drizzle/0001_init.sql), accessed with raw `pg` SQL — no ORM needed.
 * The first user ever created is automatically `admin` (bootstrap); the
 * admin UI manages the rest.
 *
 * SERVER ONLY — dynamic requires keep pg/nodemailer out of the static
 * import graph.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { newId } from "@/core/id";
import type { DbRow } from "@/lib/db/hosted-types";
import { dbStr } from "@/lib/db/hosted-types";

export const BUILTIN_SESSION_COOKIE = "tally_session";
const MAGIC_LINK_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface BuiltinUserRow {
  id: string;
  email: string;
  name: string | null;
  role: "admin" | "member" | "viewer";
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
}

// -- signed session cookies ------------------------------------------------

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function unb64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

export function signBuiltinSession(userId: string, secret: string): string {
  if (!secret) throw new Error("BUILTIN_AUTH_SECRET is required");
  const body = b64url(
    Buffer.from(JSON.stringify({ uid: userId, exp: Date.now() + SESSION_TTL_MS }), "utf8"),
  );
  const sig = b64url(createHmac("sha256", secret).update(body, "utf8").digest());
  return `${body}.${sig}`;
}

/** Returns the user id, or null when the cookie is invalid/expired. */
export function verifyBuiltinSession(cookieValue: string, secret: string): string | null {
  try {
    if (!cookieValue || !secret) return null;
    const [body, sig] = cookieValue.split(".");
    if (!body || !sig) return null;
    const expected = b64url(createHmac("sha256", secret).update(body, "utf8").digest());
    const a = Buffer.from(sig, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(unb64url(body).toString("utf8")) as {
      uid?: string;
      exp?: number;
    };
    if (typeof payload.uid !== "string" || typeof payload.exp !== "number") return null;
    if (payload.exp <= Date.now()) return null;
    return payload.uid;
  } catch {
    return null;
  }
}

// -- postgres access (raw pg, dynamic) -------------------------------------

type PgPool = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: DbRow[]; rowCount: number }>;
};

let pool: PgPool | null = null;

async function getPool(): Promise<PgPool> {
  if (pool) return pool;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("TALLY_AUTH=builtin requires DATABASE_URL");
  // Dynamic import (not require), as in api-tokens.ts: keeps pg out of the
  // static graph and lets tests replace it.
  const { Pool } = (await import("pg")) as typeof import("pg");
  pool = new Pool({ connectionString: url }) as unknown as PgPool;
  return pool;
}

function toUser(row: DbRow): BuiltinUserRow {
  return {
    id: row.id as string,
    email: row.email as string,
    name: typeof row.name === "string" ? row.name : null,
    role: row.role === "admin" || row.role === "viewer" ? row.role : "member",
    disabled: Boolean(row.disabled),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export async function getBuiltinUserById(id: string): Promise<BuiltinUserRow | null> {
  const { rows } = await (await getPool()).query(`SELECT * FROM builtin_users WHERE id = $1`, [id]);
  return rows[0] ? toUser(rows[0]) : null;
}

export async function getBuiltinUserByEmail(email: string): Promise<BuiltinUserRow | null> {
  const { rows } = await (await getPool()).query(
    `SELECT * FROM builtin_users WHERE lower(email) = lower($1)`,
    [email],
  );
  return rows[0] ? toUser(rows[0]) : null;
}

export async function listBuiltinUsers(): Promise<BuiltinUserRow[]> {
  const { rows } = await (await getPool()).query(
    `SELECT * FROM builtin_users ORDER BY created_at ASC`,
  );
  return rows.map(toUser);
}

async function createBuiltinUser(
  email: string,
  role: "admin" | "member" | "viewer",
): Promise<BuiltinUserRow> {
  const now = Date.now();
  const id = newId("usr");
  const { rows } = await (await getPool()).query(
    `INSERT INTO builtin_users (id, email, name, role, disabled, created_at, updated_at)
     VALUES ($1, $2, NULL, $3, FALSE, $4, $4) RETURNING *`,
    [id, email, role, now],
  );
  return toUser(rows[0]);
}

export async function updateBuiltinUser(
  id: string,
  patch: { role?: "admin" | "member" | "viewer"; disabled?: boolean; name?: string | null },
): Promise<void> {
  const sets: string[] = ["updated_at = $1"];
  const params: unknown[] = [Date.now()];
  let i = 2;
  if (patch.role !== undefined) {
    sets.push(`role = $${i++}`);
    params.push(patch.role);
  }
  if (patch.disabled !== undefined) {
    sets.push(`disabled = $${i++}`);
    params.push(patch.disabled);
  }
  if (patch.name !== undefined) {
    sets.push(`name = $${i++}`);
    params.push(patch.name);
  }
  params.push(id);
  await (await getPool()).query(
    `UPDATE builtin_users SET ${sets.join(", ")} WHERE id = $${i}`,
    params,
  );
}

export async function deleteBuiltinUser(id: string): Promise<void> {
  await (await getPool()).query(`DELETE FROM builtin_users WHERE id = $1`, [id]);
}

// -- magic links ------------------------------------------------------------

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** The canonical form of a plausible email address, or null. */
export function normalizeEmail(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ? normalized : null;
}

/** Whether login links go out by email. Depends on configuration only, never on an account. */
export function magicLinksAreEmailed(): boolean {
  return Boolean(process.env.SMTP_HOST);
}

/**
 * Send a login link to `normalized` (see `normalizeEmail`) if it may sign in.
 * The very first user is created here as admin. Unknown and disabled addresses
 * are ignored in silence: nothing is returned, so no caller can tell a visitor
 * which addresses have accounts.
 */
export async function requestMagicLink(normalized: string): Promise<void> {
  const base = (process.env.APP_BASE_URL ?? "").replace(/\/+$/, "");
  if (!base) throw new Error("TALLY_AUTH=builtin requires APP_BASE_URL");
  let user = await getBuiltinUserByEmail(normalized);
  if (!user) {
    const existing = await listBuiltinUsers();
    // Everyone but the first user must be invited by an admin (the admin UI
    // creates the user row with the intended role).
    if (existing.length > 0) return;
    // Bootstrap: the very first user becomes admin.
    user = await createBuiltinUser(normalized, "admin");
  }
  if (user.disabled) return;

  const token = randomBytes(32).toString("hex");
  const now = Date.now();
  await (await getPool()).query(
    `INSERT INTO builtin_login_tokens (id, user_id, token_hash, expires_at, used_at, created_at)
     VALUES ($1, $2, $3, $4, NULL, $5)`,
    [newId("mlt"), user.id, hashToken(token), now + MAGIC_LINK_TTL_MS, now],
  );

  const url = `${base}/api/auth/builtin/verify?token=${token}`;

  const emailed = await sendMagicLinkEmail(normalized, url);
  if (!emailed) {
    // Standard self-host fallback: no SMTP configured → print to server logs.
    console.log(`[tallyhand] Login link for ${normalized}: ${url}`);
  }
}

/**
 * Use up a magic token (single-use, 15 min). Returns its user's id or null.
 *
 * Checks and claims in one statement. Postgres locks the row for the first
 * request and re-tests `used_at IS NULL` for any other that was waiting, so
 * exactly one request gets the row back.
 */
export async function consumeMagicToken(token: string): Promise<string | null> {
  if (!token) return null;
  const { rows } = await (await getPool()).query(
    `UPDATE builtin_login_tokens SET used_at = $1
     WHERE token_hash = $2 AND used_at IS NULL AND expires_at > $1
       AND user_id IN (SELECT id FROM builtin_users WHERE NOT disabled)
     RETURNING user_id`,
    [Date.now(), hashToken(token)],
  );
  return rows[0] ? dbStr(rows[0], "user_id") : null;
}

async function sendMagicLinkEmail(to: string, url: string): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  if (!host) return false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nodemailer = require("nodemailer") as typeof import("nodemailer");
    const transporter = nodemailer.createTransport({
      host,
      port: Number(process.env.SMTP_PORT ?? 587),
      secure: process.env.SMTP_SECURE === "1",
      auth:
        process.env.SMTP_USER != null
          ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS ?? "" }
          : undefined,
    });
    await transporter.sendMail({
      from: process.env.SMTP_FROM ?? "tallyhand@localhost",
      to,
      subject: "Your Tallyhand login link",
      text: `Sign in to Tallyhand with this one-time link (expires in 15 minutes):\n\n${url}\n`,
    });
    return true;
  } catch (err) {
    console.error("[tallyhand] SMTP send failed, falling back to log:", err);
    return false;
  }
}

/** Test helper: drop the cached pg pool. */
export function resetBuiltinPoolForTests(): void {
  pool = null;
}
