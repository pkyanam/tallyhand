/**
 * SERVER ONLY — never import from client components.
 *
 * HTTP helpers for API v1 route handlers: response envelopes, pagination,
 * and error shapes. Every success body is `{ data: ... }` (lists add
 * `meta`); every error body is `{ error: { code, message } }`.
 */

const JSON_HEADERS = { "content-type": "application/json" };

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

/** 200 with `{ data }` envelope. */
export function ok(data: unknown): Response {
  return json({ data });
}

/** 201 with `{ data }` envelope. */
export function created(data: unknown): Response {
  return json({ data }, 201);
}

/** 204, empty body. */
export function noContent(): Response {
  return new Response(null, { status: 204 });
}

/** 404 `{ error: { code: "not_found", ... } }`. */
export function notFound(resource: string): Response {
  return json(
    { error: { code: "not_found", message: `${resource} not found` } },
    404,
  );
}

type FieldProblem = { field?: unknown; reason?: unknown; message?: unknown; path?: unknown; index?: unknown; issues?: unknown };

/** "issueDate: a date is required; items[1].startAt: Invalid date", from zod issues, field reasons or per-item lists. */
function describeProblems(details: unknown[], prefix = ""): string[] {
  return details.flatMap((detail) => {
    if (!detail || typeof detail !== "object") return [];
    const { field, reason, message, path, index, issues } = detail as FieldProblem;
    if (Array.isArray(issues)) return describeProblems(issues, typeof index === "number" ? `items[${index}]` : prefix);
    const text = reason ?? message;
    if (typeof text !== "string") return [];
    const where = [prefix, field ?? (Array.isArray(path) ? path.map(String).join(".") : "")].filter(Boolean).join(".");
    return [`${where}${where ? ": " : ""}${text.replace(/^Invalid input: expected .*, received undefined$/, "is required")}`];
  });
}

/**
 * 400 `{ error: { code: "bad_request", message, details? } }`. The message names
 * each field and its problem, because many clients show only the message.
 */
export function badRequest(message: string, details?: unknown): Response {
  const error: { code: string; message: string; details?: unknown } = {
    code: "bad_request",
    message,
  };
  if (Array.isArray(details)) error.details = details.flatMap(issue => {
    if (!issue || typeof issue !== "object") return [issue];
    if (typeof issue.field === "string" && typeof issue.reason === "string") return [{ code: issue.code ?? "invalid_value", field: issue.field, reason: issue.reason }];
    if (!Array.isArray(issue.path) || typeof issue.code !== "string") return [issue];
    const path = issue.path.map(String);
    const keys = issue.code === "unrecognized_keys" && Array.isArray(issue.keys) ? issue.keys : [undefined];
    return keys.map((key: unknown) => ({ code: issue.code ?? "invalid_value", field: [...path, ...(typeof key === "string" ? [key] : [])].join("."), reason: typeof key === "string" && /^Unrecognized key/.test(issue.message) ? "Unsupported field" : issue.message, ...(issue.expected ? { expected: issue.expected } : {}) }));
  });
  else if (details !== undefined) error.details = details;
  // Messages that end a sentence already say what is wrong.
  if (Array.isArray(error.details) && !/[.!?]$/.test(message)) {
    const problems = describeProblems(error.details);
    const shown = problems.slice(0, 5).join("; ");
    if (shown) error.message = `${message}: ${shown}${problems.length > 5 ? `; and ${problems.length - 5} more` : ""}`;
  }
  return json({ error }, 400);
}

/**
 * 409 `{ error: { code: "conflict", ... } }` — a create with this id already
 * exists. The browser mirror retries creates after partial failures, so a
 * duplicate id is a retry signal (PUT-style upsert intent), not a
 * validation failure. For custom messages + details, see
 * `src/app/api/v1/_lib/errors.ts`.
 */
export function conflict(resource: string): Response {
  return json(
    {
      error: {
        code: "conflict",
        message: `${resource} with this id already exists`,
      },
    },
    409,
  );
}

export interface Pagination {
  limit: number;
  /** Offset into the full result set. */
  cursor: number;
}

/**
 * Parse `?limit=` (default 50, max 200) and `?cursor=` (opaque base64
 * offset token from a previous response's `meta.nextCursor`).
 */
export function parsePagination(req: Request): Pagination {
  const url = new URL(req.url);
  const rawLimit = Number(url.searchParams.get("limit"));
  const limit = Math.min(
    200,
    Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 50),
  );
  let cursor = 0;
  const cursorParam = url.searchParams.get("cursor");
  if (cursorParam) {
    try {
      const decoded = Buffer.from(cursorParam, "base64").toString("utf8");
      const n = Number(decoded);
      if (Number.isInteger(n) && n >= 0) cursor = n;
    } catch {
      /* malformed cursor → start over */
    }
  }
  return { limit, cursor };
}

/**
 * Slice a full result array into a `{ data, meta }` page. `nextCursor` is
 * an opaque base64 token, or null when this is the last page.
 */
export function paginated<T>(
  all: T[],
  limit: number,
  cursor: number,
  total?: number,
): Response {
  const data = all.slice(cursor, cursor + limit);
  const nextOffset = cursor + data.length;
  const nextCursor =
    nextOffset < all.length ? Buffer.from(String(nextOffset)).toString("base64") : null;
  return json({
    data,
    meta: { limit, nextCursor, total: total ?? all.length },
  });
}
