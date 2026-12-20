/** One shape for every refused tool call: code, a message that names the problem, and the API's details. */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { ZodError } from "zod";
import { ApiError } from "./client.js";

export function toolError(e: unknown): CallToolResult & { isError: true } {
  const error = e instanceof ZodError
    ? { code: "invalid_input", message: e.issues.map(i => i.path.length > 0 ? `${i.path.map(String).join(".")}: ${i.message}` : i.message).join("; "),
        details: e.issues.map(i => ({ code: i.code, field: i.path.map(String).join("."), reason: i.message })) }
    : { code: e instanceof ApiError ? e.code : "error", message: e instanceof Error ? e.message : String(e),
        ...(e instanceof ApiError && e.details !== undefined ? { details: e.details } : {}) };
  return { structuredContent: { data: { error } }, content: [{ type: "text", text: JSON.stringify({ error }) }], isError: true };
}
