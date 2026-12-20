import { withApiRequestCache } from "@/lib/auth/request-cache";
import { getServerProvider } from "@/server/provider";
import { requireApiOrSession } from "../../_lib/sync-auth";
import { badRequest, noContent, notFound, ok } from "@/server/http";
import { withIdempotency } from "../../_lib/idempotency";
import { taskPatchSchema } from "@/server/validation";
import { assertEntryDeletable, checkedEntryPatch, exclusively } from "@/core/billing-workflows";
import { withBillingErrors } from "../../invoices/_lib/billing-errors";
import { isDryRun } from "../../_lib/query";
import { withRunningTime } from "../_lib/running";

export const runtime = "nodejs";

async function GETHandler(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const params = await ctx.params;
  const authErr = await requireApiOrSession(req);
  if (authErr) return authErr;
  const task = await getServerProvider().getTask(params.id);
  if (!task) return notFound("task");
  return ok(withRunningTime(req, task));
}

async function PATCHHandler(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const params = await ctx.params;
  const authErr = await requireApiOrSession(req);
  if (authErr) return authErr;
  return withIdempotency(req, async () => {
    const provider = getServerProvider();
    const existing = await provider.getTask(params.id);
    if (!existing) return notFound("task");
    const body: unknown = await req.json().catch(() => null);
    const parsed = taskPatchSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Invalid task patch", parsed.error.issues);
    }
    if (parsed.data.projectId) {
      const project = await provider.getProject(parsed.data.projectId);
      if (!project) {
        return notFound(`project "${parsed.data.projectId}"`);
      }
    }
    const startAt = parsed.data.startAt ?? existing.startAt;
    const endAt = parsed.data.endAt ?? existing.endAt;
    if (endAt !== 0 && endAt < startAt) {
      return badRequest("endAt must be >= startAt (or 0 for an open timer)");
    }
    return withBillingErrors(async () => {
      await exclusively(provider, async () => {
        const current = (await provider.getTask(params.id)) ?? existing;
        await provider.updateTask(params.id, await checkedEntryPatch(provider, "task", current, parsed.data));
      });
      return ok(await provider.getTask(params.id));
    });
  });
}

async function DELETEHandler(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const params = await ctx.params;
  const authErr = await requireApiOrSession(req, { preview: true });
  if (authErr) return authErr;
  const provider = getServerProvider();
  const existing = await provider.getTask(params.id);
  if (!existing) return notFound("task");
  return withBillingErrors(async () => {
    await assertEntryDeletable(provider, "task", existing);
    if (isDryRun(req)) {
      return ok({
        dryRun: true,
        wouldDelete: {
          entity: "task",
          id: existing.id,
          name: existing.name,
          durationMinutes: existing.durationMinutes,
        },
      });
    }
    await provider.removeTask(params.id);
    return noContent();
  });
}

export const GET = withApiRequestCache(GETHandler);
export const PATCH = withApiRequestCache(PATCHHandler);
export const DELETE = withApiRequestCache(DELETEHandler);
