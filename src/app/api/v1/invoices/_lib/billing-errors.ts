/** Turn a refused billing change into the API's error envelope; rethrow anything else. */
import { badRequest, notFound } from "@/server/http";
import { conflict } from "../../_lib/errors";

export async function withBillingErrors(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    const { status, message, details } = (error ?? {}) as { status?: number; message?: string; details?: unknown };
    // 409 also covers a database-level refusal, when another request won a race.
    if (status === 409) return conflict(message ?? "Conflicts with an existing invoice", details);
    if (status === 400) return badRequest(message ?? "Invalid invoice");
    if (status === 404) return notFound("invoice");
    throw error;
  }
}
