import { withApiRequestCache } from "@/lib/auth/request-cache";
import { getServerProvider } from "@/server/provider";
import { requireApiOrSession } from "../../_lib/sync-auth";
import { badRequest, noContent, notFound, ok } from "@/server/http";
import { withIdempotency } from "../../_lib/idempotency";
import { expensePatchSchema } from "@/server/validation";
import { assertEntryDeletable, checkedEntryPatch, exclusively } from "@/core/billing-workflows";
import { withBillingErrors } from "../../invoices/_lib/billing-errors";
import { isDryRun } from "../../_lib/query";

export const runtime = "nodejs";

async function GETHandler(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const params = await ctx.params;
  const authErr = await requireApiOrSession(req);
  if (authErr) return authErr;
  const expense = await getServerProvider().getExpense(params.id);
  if (!expense) return notFound("expense");
  return ok(expense);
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
    const existing = await provider.getExpense(params.id);
    if (!existing) return notFound("expense");
    const body: unknown = await req.json().catch(() => null);
    const parsed = expensePatchSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Invalid expense patch", parsed.error.issues);
    }
    if (parsed.data.projectId) {
      const project = await provider.getProject(parsed.data.projectId);
      if (!project) {
        return notFound(`project "${parsed.data.projectId}"`);
      }
    }
    if (parsed.data.clientId) {
      const client = await provider.getClient(parsed.data.clientId);
      if (!client) return notFound(`client "${parsed.data.clientId}"`);
    }
    return withBillingErrors(async () => {
      await exclusively(provider, async () => {
        const current = (await provider.getExpense(params.id)) ?? existing;
        await provider.updateExpense(params.id, await checkedEntryPatch(provider, "expense", current, parsed.data));
      });
      return ok(await provider.getExpense(params.id));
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
  const existing = await provider.getExpense(params.id);
  if (!existing) return notFound("expense");
  return withBillingErrors(async () => {
    await assertEntryDeletable(provider, "expense", existing);
    if (isDryRun(req)) {
      return ok({
        dryRun: true,
        wouldDelete: {
          entity: "expense",
          id: existing.id,
          amount: existing.amount,
          category: existing.category,
        },
      });
    }
    await provider.removeExpense(params.id);
    return noContent();
  });
}

export const GET = withApiRequestCache(GETHandler);
export const PATCH = withApiRequestCache(PATCHHandler);
export const DELETE = withApiRequestCache(DELETEHandler);
