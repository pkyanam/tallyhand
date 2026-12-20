/**
 * GET /api/auth/builtin/verify?token=… — magic-link callback.
 *
 * Validates the single-use token, sets the `tally_session` cookie
 * (HMAC-signed, 30 days), and redirects to `?next=` (this site only) or `/`.
 */
import { NextResponse } from "next/server";
import { parseAuth } from "@/lib/mode";
import { safeLocalNext } from "@/app/login/oauth/continue/validation";
import {
  BUILTIN_SESSION_COOKIE,
  consumeMagicToken,
  signBuiltinSession,
} from "@/lib/auth/builtin";

export const runtime = "nodejs";
// The auth mode is runtime configuration. Without this, a build made with no
// environment values freezes the "not enabled" answer into a static file.
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(req: Request) {
  if (parseAuth() !== "builtin") {
    return NextResponse.json({ error: "Builtin auth is not enabled" }, { status: 404, headers: NO_STORE });
  }
  const url = new URL(req.url);
  let session: string | null;
  try {
    const secret = process.env.BUILTIN_AUTH_SECRET ?? "";
    // Checked first so a misconfigured server does not use up the link.
    if (!secret) throw new Error("BUILTIN_AUTH_SECRET is required");
    const userId = await consumeMagicToken(url.searchParams.get("token") ?? "");
    session = userId && signBuiltinSession(userId, secret);
  } catch (err) {
    console.error("[tallyhand] login link check failed:", err instanceof Error ? err.message : "unknown error");
    return NextResponse.json(
      { error: "Sign-in is unavailable right now. Try again in a few minutes." },
      { status: 503, headers: NO_STORE },
    );
  }
  if (!session) {
    return NextResponse.json(
      { error: "This login link is invalid or expired. Request a new one at /login." },
      { status: 400, headers: NO_STORE },
    );
  }
  const next = safeLocalNext(url.searchParams.get("next") ?? "/");
  const res = NextResponse.redirect(new URL(next, url.origin), { headers: NO_STORE });
  res.cookies.set(BUILTIN_SESSION_COOKIE, session, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 30 * 24 * 60 * 60,
  });
  return res;
}
