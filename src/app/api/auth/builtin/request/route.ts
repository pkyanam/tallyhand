/**
 * POST /api/auth/builtin/request — magic-link request.
 *
 * Body: { "email": "you@example.com" }
 *
 * Public endpoint. Every well-formed address gets the same reply, after at
 * least the same delay, whether or not it has an account. Never returns the
 * login URL — when no SMTP is configured the link is printed to the server
 * logs (operator forwards it), never to the API caller.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { parseAuth } from "@/lib/mode";
import { hitRateLimit, limitByAddress, tooManyRequests } from "@/lib/share/rate-limit";
import { magicLinksAreEmailed, normalizeEmail, requestMagicLink } from "@/lib/auth/builtin";

export const runtime = "nodejs";

const Body = z.object({ email: z.string().min(1).max(320) });

/** Hides the extra work (token insert, email) that only a real account causes. */
const MIN_RESPONSE_MS = 1000;

export async function POST(req: Request) {
  if (parseAuth() !== "builtin") {
    return NextResponse.json({ error: "Builtin auth is not enabled" }, { status: 404 });
  }
  const limited = limitByAddress("signInPerAddress", req.headers);
  if (limited) return limited;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = Body.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Email is required" }, { status: 400 });
  }
  const email = normalizeEmail(parsed.data.email);
  if (!email) {
    return NextResponse.json({ error: "Invalid email address" }, { status: 400 });
  }
  // Counted whether or not the address has an account, so a refusal says nothing.
  const wait = hitRateLimit("signInPerEmail", email);
  if (wait) return tooManyRequests(wait);
  try {
    await Promise.all([
      requestMagicLink(email),
      new Promise((resolve) => setTimeout(resolve, MIN_RESPONSE_MS)),
    ]);
  } catch (err) {
    // Database and configuration errors are for the operator, not the caller.
    console.error("[tallyhand] login link request failed:", err instanceof Error ? err.message : "unknown error");
    return NextResponse.json(
      { error: "Sign-in is unavailable right now. Try again in a few minutes." },
      { status: 503 },
    );
  }
  const emailed = magicLinksAreEmailed();
  return NextResponse.json({
    ok: true,
    emailed,
    message: emailed
      ? "If this address has an account, a login link is on its way. It expires in 15 minutes."
      : "If this address has an account, its login link was printed to the server logs, because this server has no email service set up.",
  });
}
