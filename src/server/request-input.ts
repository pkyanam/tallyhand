/**
 * SERVER ONLY — never import from client components.
 *
 * Refuse a request the server would only partly read. A preview flag in the
 * wrong place used to be ignored and the action performed; an unknown filter
 * used to return everything. The API auth gates run this check with nothing
 * allowed, so a route must name what it reads and a new route is safe by
 * default. It runs before any idempotency key is used up.
 */
import { badRequest } from "./http";

export interface AcceptedInput {
  /** Query parameters the route reads, in camelCase; the snake_case alias is accepted too. */
  query?: readonly string[];
  /** The route honours `?dry_run=true`; "query or body" if it also reads `dryRun` from the body. */
  preview?: boolean | "query or body";
  /**
   * The only body fields the route reads. Leave out when a strict schema
   * checks the body, or pass "route" when the route reads it itself and calls `bodyProblem`.
   */
  body?: readonly string[] | "route";
}

const plain = (name: string) => name.toLowerCase().replace(/[-_]/g, "");
const isPreviewFlag = (name: string) => ["dryrun", "preview", "previewonly"].includes(plain(name));
const PREVIEW_PARAMS = ["dry_run", "dry-run"];
/** Added by hosting and sign-in infrastructure, never by a caller asking for something. */
const isInfrastructure = (name: string) => /^(__clerk|_vercel|x-vercel-)/.test(name);
const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** What to say about a preview flag nothing will read. `where` names the place it was found. */
export function misplacedPreview(flag: string, where: string, hasPreview: boolean): string {
  return `Nothing was done: the preview flag "${flag}" in the ${where} is not read by this operation. ${hasPreview
    ? "To preview it, add ?dry_run=true to the address; in an MCP workspace tool, pass dryRun as its own argument beside operationId."
    : "It has no preview. Leave the flag out to perform it."}`;
}

type Problem = { message: string; details: object[] };
const refuse = (message: string, field: string, reason: string): Problem => ({ message, details: [{ code: "unsupported_input", field, reason }] });
const misplaced = (flag: string, where: string, hasPreview: boolean) =>
  refuse(misplacedPreview(flag, where, hasPreview), flag, hasPreview ? "Use the query parameter dry_run=true" : "This operation has no preview");

/** The same check for a body a route has already parsed. `fields` undefined: look for preview flags only. */
export function bodyProblem(body: unknown, fields: readonly string[] | undefined, preview: AcceptedInput["preview"] = false): Problem | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  for (const [name, value] of Object.entries(body)) {
    // A preview flag of another type must not count as "not a preview": "true" ran reminders for real.
    if (name === "dryRun" && preview === "query or body" && typeof value !== "boolean") {
      return refuse(`Nothing was done: dryRun must be true or false, not ${JSON.stringify(value)}. To preview, send "dryRun": true; to perform it, leave dryRun out.`, name, "Use true or false");
    }
    if (fields?.includes(name) || (name === "dryRun" && preview === "query or body")) continue;
    if (isPreviewFlag(name)) return misplaced(name, "request body", Boolean(preview));
    if (fields) {
      return refuse(`Unknown field "${name}". Nothing was done. ${
        fields.length > 0 ? `Supported: ${fields.join(", ")}.` : "This operation takes no body fields."}`, name, "Unsupported field");
    }
  }
  return null;
}

/** Why this request must be refused, or null when the route reads all of it. */
export async function inputProblem(req: Request, accepted: AcceptedInput = {}): Promise<Problem | null> {
  const writes = req.method !== "GET" && req.method !== "HEAD";
  const hasPreview = Boolean(accepted.preview);

  const query = accepted.query ?? [];
  const known = new Set(query.flatMap((name) => [name, snake(name)]));
  const params = new URL(req.url).searchParams;
  // Only the first of two would be read, so dry_run=false&dry_run=true could act.
  const flags = [...params.keys()].filter((name) => PREVIEW_PARAMS.includes(name));
  if (hasPreview && flags.length > 1) return refuse("Nothing was done: send dry_run once, as true or false.", flags[0], "Send dry_run once");
  for (const [name, value] of params) {
    if (known.has(name) || isInfrastructure(name)) continue;
    // dry_run=false asks for the real thing, which is what happens.
    if (PREVIEW_PARAMS.includes(name) && (value === "false" || (value === "true" && hasPreview))) continue;
    if (PREVIEW_PARAMS.includes(name) && hasPreview) return refuse(`Nothing was done: ${name} must be true or false, not ${JSON.stringify(value)}.`, name, "Use true or false");
    if (isPreviewFlag(name)) return misplaced(name, "query", hasPreview);
    const supported = [...query, ...(hasPreview ? ["dry_run"] : [])];
    return refuse(`Unknown query parameter "${name}".${writes ? " Nothing was done." : ""} ${
      supported.length > 0 ? `Supported: ${supported.join(", ")}.` : "None are supported here."}`, name, "Unsupported query parameter");
  }
  if (!writes) return null;

  for (const name of req.headers.keys()) if (isPreviewFlag(name.replace(/^x-/, ""))) return misplaced(name, "headers", hasPreview);

  if (accepted.body === "route") return null;
  const fields = accepted.body ?? (req.method === "DELETE" ? [] : undefined);
  return bodyProblem(await req.clone().json().catch(() => null), fields, accepted.preview);
}

/** 400 naming what would have been ignored, or null when the request may proceed. */
export async function refuseUnreadInput(req: Request, accepted?: AcceptedInput): Promise<Response | null> {
  const problem = await inputProblem(req, accepted);
  return problem && badRequest(problem.message, problem.details);
}
