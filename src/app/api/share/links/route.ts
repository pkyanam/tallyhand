/**
 * /api/share/links — authenticated share-link management (hosted).
 * POST: create a signed share link for the caller's own data.
 * GET:  list the caller's share links.
 */
import { NextResponse } from "next/server";
import { resolveUserId } from "@/lib/auth/session";
import { bodyProblem, inputProblem } from "@/server/request-input";
import { getShareDeps } from "@/lib/share/server-deps";
import { createShareLink, CreateShareSchema } from "@/lib/share/service";

export const runtime = "nodejs";

function errorStatus(err: unknown, fallback = 500): number {
  if (err && typeof err === "object" && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status <= 599) {
      return status;
    }
  }
  return fallback;
}

export async function GET() {
  try {
    await resolveUserId();
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const deps = getShareDeps();
    const links = await deps.ownerProvider.listShareLinks();
    return NextResponse.json({ links });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to list share links";
    return NextResponse.json({ error: message }, { status: errorStatus(err) });
  }
}

export async function POST(req: Request) {
  try {
    await resolveUserId();
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const problem = await inputProblem(req, { body: "route" });
  if (problem) return NextResponse.json({ error: problem.message }, { status: 400 });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const ignored = bodyProblem(body, ["type", "target", "expiresInDays"]);
  if (ignored) return NextResponse.json({ error: ignored.message }, { status: 400 });
  const parsed = CreateShareSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid share request", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  try {
    const deps = getShareDeps();
    const created = await createShareLink(deps, parsed.data);
    return NextResponse.json(
      { link: created.link, token: created.token, url: created.url },
      { status: 201 },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to create share link";
    const status = errorStatus(err, /not found/i.test(message) ? 404 : 500);
    return NextResponse.json({ error: message }, { status });
  }
}
