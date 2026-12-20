/**
 * POST /api/share/approve — PUBLIC timesheet approval.
 * Body: { token, approverName?, note? }
 * One approval per link+week (409 on repeat); expired/revoked links rejected.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { bodyProblem, inputProblem } from "@/server/request-input";
import { getShareDeps } from "@/lib/share/server-deps";
import { publicShareError } from "@/lib/share/public-view";
import { limitByAddress } from "@/lib/share/rate-limit";
import { approveTimesheet } from "@/lib/share/service";

export const runtime = "nodejs";

const Body = z.object({
  token: z.string().min(1),
  approverName: z.string().max(120).optional(),
  note: z.string().max(1000).optional(),
});

export async function POST(req: Request) {
  const limited = limitByAddress("shareAction", req.headers);
  if (limited) return limited;
  const problem = await inputProblem(req, { body: "route" });
  if (problem) return NextResponse.json({ error: problem.message }, { status: 400 });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const ignored = bodyProblem(body, ["token", "approverName", "note"]);
  if (ignored) return NextResponse.json({ error: ignored.message }, { status: 400 });
  const parsed = Body.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "A share token is required" }, { status: 400 });
  }
  try {
    const deps = getShareDeps();
    const approval = await approveTimesheet(deps, parsed.data.token, {
      approverName: parsed.data.approverName,
      note: parsed.data.note,
    });
    // The stored row also names the owner, client and link ids: return only
    // what the approver submitted and when it was recorded.
    const { weekStartMs, approvedAt, approverName, note } = approval;
    return NextResponse.json(
      { approval: { weekStartMs, approvedAt, approverName, note } },
      { status: 201 },
    );
  } catch (err) {
    const { status, message } = publicShareError(err, "Approval failed");
    return NextResponse.json({ error: message }, { status });
  }
}
