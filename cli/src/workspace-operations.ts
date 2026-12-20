/** Capability-resolved operations share REST permissions and validation. */
import { z } from "zod";
import { needAuth, type Api } from "./commands.js";
export const operationInputSchema = z.object({
  operationId: z.string().min(1), params: z.record(z.string(), z.string()).default({}),
  query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  body: z.unknown().optional(), dryRun: z.boolean().optional(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
}).strict();
const isPreviewFlag = (name: string) => /^(dry[-_]?run|preview)$/i.test(name);
export type WorkspaceScope = "tally:read" | "tally:write" | "tally:manage";
export const financialOperationSchema = z.object({
  action: z.enum(["timeline", "payments", "reconcile", "checkout"]),
  invoiceId: z.string().regex(/^[A-Za-z0-9_-]+$/).optional(),
  grant: z.string().min(1),
  operationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  cancelUrl: z.string().url().optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(2048).optional(),
  paymentCursor: z.string().max(2048).optional(),
  providerCursors: z.record(z.string(), z.string().max(2048)).optional(),
}).strict().refine(input => !["timeline", "checkout"].includes(input.action) || !!input.invoiceId, {
  message: "This action requires invoiceId", path: ["invoiceId"],
}).refine(input => input.action !== "checkout" || !!input.operationId, {
  message: "Checkout requires a stable operationId", path: ["operationId"],
});

export async function requestFinancialOperation(api: Api, input: unknown) {
  const args = financialOperationSchema.parse(input);
  needAuth(api);
  if (!api.requestFinancialOperation) throw new Error("Financial operations are unavailable on this backend");
  return api.requestFinancialOperation(args);
}
export async function requestOperation(api: Api, input: unknown, scope: WorkspaceScope) {
  const args = operationInputSchema.parse(input); needAuth(api);
  if (!api.capabilities || !api.requestWorkspaceOperation) throw new Error("Workspace operation requests are unavailable on this backend");
  const capabilities = await api.capabilities();
  const operation = capabilities.operations?.find((item: any) => item.operationId === args.operationId);
  if (!operation) throw new Error("Unknown operationId; inspect capabilities.operations");
  // A JSON-encoded string is the usual slip. Parsing it would guess at what was meant, so say how to send it.
  if (args.body !== undefined && (args.body === null || typeof args.body !== "object")) {
    throw new Error(typeof args.body === "string"
      ? "body is a string; nothing was sent. Pass body as an object, not a string: the JSON itself, not JSON text."
      : `body is ${JSON.stringify(args.body)}; nothing was sent. Leave body out when the operation takes none; otherwise pass it as an object.`);
  }
  if (args.dryRun === true && !operation.dryRun) throw new Error(`${args.operationId} has no preview; nothing was sent. Check the request with the user, then repeat it without dryRun to perform it.`);
  const requiredScope = args.dryRun === true ? operation.dryRunRequiredScope ?? operation.requiredScope : operation.requiredScope;
  const allowedNow = args.dryRun === true ? operation.dryRunAllowedNow ?? operation.allowedNow : operation.allowedNow;
  if (requiredScope !== scope) throw new Error(`Use the operation tool matching its required scope: ${requiredScope}`);
  if (allowedNow === false || operation.supportedByBackend === false) {
    if (args.dryRun === true && operation.allowedNow !== false) throw new Error(`Previewing ${args.operationId} needs the ${requiredScope} scope, which this connection lacks; nothing was sent`);
    throw new Error(operation.authorizationReason ?? "Operation is unavailable for this caller");
  }
  const own = "Pass dryRun as its own argument beside operationId. Nothing was sent.";
  const names = [...String(operation.path).matchAll(/\{([^}]+)\}/g)].map(match => match[1]);
  for (const name of Object.keys(args.params)) {
    if (isPreviewFlag(name)) throw new Error(`"${name}" inside params is not read. ${own}`);
    if (!names.includes(name)) throw new Error(`Unknown path parameter "${name}"; nothing was sent. ${names.length > 0 ? `This operation takes: ${names.join(", ")}` : "This operation takes none"}`);
  }
  // The API reads `dry_run`; with a dryRun argument as well, one of the two would be ignored.
  const misplaced = Object.keys(args.query ?? {}).find(name => isPreviewFlag(name) && (name !== "dry_run" || args.dryRun !== undefined));
  if (misplaced) throw new Error(`"${misplaced}" inside query is not read. ${own}`);
  let path = String(operation.path).replace(/\{([^}]+)\}/g, (_match, name) => {
    const value = args.params[name];
    if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`Missing or invalid path parameter: ${name}`);
    return encodeURIComponent(value);
  });
  if (!path.startsWith("/api/v1/")) throw new Error("Unsupported operation destination");
  return api.requestWorkspaceOperation({ method: operation.method, path, body: args.body, query: args.query, dryRun: operation.dryRun ? args.dryRun : undefined, idempotencyKey: args.idempotencyKey });
}
