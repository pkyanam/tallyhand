import { withApiRequestCache } from "@/lib/auth/request-cache";
import { getServerProvider } from "@/server/provider";
import { requireApiOrSession } from "../_lib/sync-auth";
import { badRequest, conflict, created, notFound, paginated, parsePagination } from "@/server/http";
import { withIdempotency } from "../_lib/idempotency";
import { retainerCreateSchema } from "@/server/validation";
import type { RecurringCapableProvider } from "@/server/scheduler";
import type { RetainerStatus, RetainerType } from "@/core/recurring";
import {
  aliasedParam,
  applySort,
  parseSort,
  sortUsage,
} from "../_lib/query";

export const runtime = "nodejs";

function asRetainers(provider: unknown): RecurringCapableProvider {
  return provider as RecurringCapableProvider;
}

const STATUSES: RetainerStatus[] = ["active", "paused", "depleted", "ended"];
const TYPES: RetainerType[] = ["prepaid-hours", "monthly-fee"];
const SORT_FIELDS = ["startDate", "name", "createdAt"] as const;

async function GETHandler(req: Request) {
  const authErr = await requireApiOrSession(req, { query: ["limit", "cursor", "sort", "clientId", "status", "type"] });
  if (authErr) return authErr;
  const { limit, cursor } = parsePagination(req);
  const provider = asRetainers(getServerProvider());
  const search = new URL(req.url).searchParams;
  const clientId = aliasedParam(search, "clientId", "client_id");
  const statusParam = search.get("status");
  const status = STATUSES.includes(statusParam as RetainerStatus)
    ? (statusParam as RetainerStatus)
    : undefined;
  const typeParam = search.get("type");
  const type = TYPES.includes(typeParam as RetainerType)
    ? (typeParam as RetainerType)
    : undefined;
  const sort = parseSort(req, SORT_FIELDS);
  if (sort === "invalid") {
    return badRequest(`sort must be one of: ${sortUsage(SORT_FIELDS)}`);
  }

  const retainers = clientId
    ? await provider.listRetainersByClient(clientId)
    : await provider.listRetainers(status);
  let filtered = status && clientId ? retainers.filter((r) => r.status === status) : retainers;
  if (type) filtered = filtered.filter((r) => r.type === type);
  return paginated(sort ? applySort(filtered, sort) : filtered, limit, cursor);
}

async function POSTHandler(req: Request) {
  const authErr = await requireApiOrSession(req);
  if (authErr) return authErr;
  return withIdempotency(req, async () => {
    const body: unknown = await req.json().catch(() => null);
    const parsed = retainerCreateSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Invalid retainer", parsed.error.issues);
    }
    const provider = asRetainers(getServerProvider());
    // Mirror retry-safety: a retried create must not collide on the id.
    if (parsed.data.id && (await provider.getRetainer(parsed.data.id))) {
      return conflict("retainer");
    }
    const client = await provider.getClient(parsed.data.clientId);
    if (!client) {
      return notFound(`client "${parsed.data.clientId}"`);
    }
    if (parsed.data.recurringScheduleId) {
      const schedule = await provider.getRecurringSchedule(parsed.data.recurringScheduleId);
      if (!schedule) {
        return notFound(`recurring schedule "${parsed.data.recurringScheduleId}"`);
      }
    }
    if (parsed.data.endDate != null && parsed.data.endDate < parsed.data.startDate) {
      return badRequest("endDate must be >= startDate");
    }
    if (parsed.data.type === "prepaid-hours" && parsed.data.totalHours == null) {
      return badRequest("prepaid-hours retainers need totalHours");
    }
    const retainer = await provider.createRetainer(parsed.data);
    return created(retainer);
  });
}

export const GET = withApiRequestCache(GETHandler);
export const POST = withApiRequestCache(POSTHandler);
