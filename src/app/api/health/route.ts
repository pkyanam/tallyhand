/**
 * GET /api/health — health probe for Docker / reverse proxies.
 *
 * Reports the running server, not the build: the env contract is checked on
 * every call, and a shared database is asked a real question, so a
 * misconfigured or disconnected container answers 503 instead of serving 500s.
 */
import { NextResponse } from "next/server";
import { getConfig, validateConfig, type TallyStorage } from "@/lib/mode";
import { getServerProviderForUser } from "@/server/provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** Public endpoint: however often it is called, the database is asked at most this often. */
const CHECK_EVERY_MS = 30_000;
const CHECK_TIMEOUT_MS = 5_000;
const SHARED_STORAGE: TallyStorage[] = ["postgres", "neon", "convex"];

let lastCheck: { at: number; result: Promise<boolean> } | null = null;

async function askStorage(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // An indexed read for an owner that cannot exist: exercises the connection
    // and credentials without touching anyone's data.
    await Promise.race([
      getServerProviderForUser("health-check").getClient("health-check"),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), CHECK_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch (err) {
    console.error("[tallyhand] storage health check failed:", err instanceof Error ? err.message : "unknown error");
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function storageAnswers(now = Date.now()): Promise<boolean> {
  if (!lastCheck || now - lastCheck.at >= CHECK_EVERY_MS) lastCheck = { at: now, result: askStorage() };
  return lastCheck.result;
}

export async function GET() {
  const config = getConfig();
  const problems = config.hosted ? validateConfig() : [];
  if (problems.length === 0 && SHARED_STORAGE.includes(config.storage) && !(await storageAnswers())) {
    problems.push(`The ${config.storage} database is not answering`);
  }
  const headers = { "Cache-Control": "no-store" };
  if (problems.length > 0) {
    return NextResponse.json({ ok: false, problems }, { status: 503, headers });
  }
  return NextResponse.json(
    { ok: true, storage: config.storage, auth: config.auth, hosted: config.hosted },
    { headers },
  );
}
