import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ok } from "@/server/http";

export const runtime = "nodejs";
// Answer from a running server: a prerendered file says "ok" even when none is.
export const dynamic = "force-dynamic";

function appVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** Liveness probe. No auth — used by uptime checks and deploy verification. */
export async function GET() {
  const response = ok({ status: "ok", version: appVersion() });
  response.headers.set("Cache-Control", "no-store");
  return response;
}
