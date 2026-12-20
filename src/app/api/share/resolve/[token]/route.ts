/**
 * GET /api/share/resolve/[token] — PUBLIC share-token resolution.
 * The signed token is the capability: verifies HMAC, expiry, type,
 * revocation, then returns only the visitor-safe fields (`toPublicShare`).
 */
import { NextResponse } from "next/server";
import { getShareDeps } from "@/lib/share/server-deps";
import { publicShareError, toPublicShare } from "@/lib/share/public-view";
import { limitByAddress } from "@/lib/share/rate-limit";
import { resolveShareToken } from "@/lib/share/service";

export const runtime = "nodejs";

export async function GET(req: Request, props: { params: Promise<{ token: string }> }) {
  const limited = limitByAddress("shareView", req.headers);
  if (limited) return limited;
  const params = await props.params;
  const { token } = params;
  try {
    const deps = getShareDeps();
    const resolved = await resolveShareToken(deps, token);
    return NextResponse.json(toPublicShare(resolved), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const { status, message } = publicShareError(err, "Failed to resolve share link");
    return NextResponse.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
