import { withApiRequestCache } from "@/lib/auth/request-cache";
import { getServerProvider } from "@/server/provider";
import { requireApiOrSession } from "../_lib/sync-auth";
import { badRequest, conflict, created, paginated, parsePagination } from "@/server/http";
import { withIdempotency } from "../_lib/idempotency";
import { clientCreateSchema } from "@/server/validation";
import {
  aliasedParam,
  applySort,
  filterSearch,
  parseSort,
  sortUsage,
  triBool,
} from "../_lib/query";

export const runtime = "nodejs";

const SORT_FIELDS = ["name", "createdAt"] as const;

async function GETHandler(req: Request) {
  const authErr = await requireApiOrSession(req, { query: ["limit", "cursor", "sort", "search", "includeArchived"] });
  if (authErr) return authErr;
  const { limit, cursor } = parsePagination(req);
  const search = new URL(req.url).searchParams;
  const sort = parseSort(req, SORT_FIELDS);
  if (sort === "invalid") {
    return badRequest(`sort must be one of: ${sortUsage(SORT_FIELDS)}`);
  }
  const includeArchived = triBool(aliasedParam(search, "includeArchived", "include_archived")) === true;
  let clients = await getServerProvider().listClients(includeArchived);
  clients = filterSearch(clients, search.get("search"), [
    (c) => c.name,
    (c) => c.email,
  ]);
  if (sort) clients = applySort(clients, sort);
  return paginated(clients, limit, cursor);
}

async function POSTHandler(req: Request) {
  const authErr = await requireApiOrSession(req);
  if (authErr) return authErr;
  return withIdempotency(req, async () => {
    const body: unknown = await req.json().catch(() => null);
    const parsed = clientCreateSchema.safeParse(body);
    if (!parsed.success) {
      return badRequest("Invalid client", parsed.error.issues);
    }
    const provider = getServerProvider();
    // Mirror retry-safety: a retried create must not collide on the id.
    if (parsed.data.id && (await provider.getClient(parsed.data.id))) {
      return conflict("client");
    }
    const client = await provider.createClient(parsed.data);
    return created(client);
  });
}

export const GET = withApiRequestCache(GETHandler);
export const POST = withApiRequestCache(POSTHandler);
