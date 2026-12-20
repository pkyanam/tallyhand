import { beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("next/cache", () => ({ unstable_noStore: () => { calls.push("noStore"); } }));
vi.mock("@/server/provider", () => {
  const provider = (name: string) => () => { calls.push(name); return { createShareLink: () => {} }; };
  return { getServerProvider: provider("owner"), getServerProviderForUser: provider("forUser") };
});
import { getShareDeps } from "./server-deps";

beforeEach(() => { calls.length = 0; vi.stubEnv("TALLY_SHARE_SECRET", "s".repeat(40)); });

// Without this Next.js caches the link row and the shared records for a year:
// a revoked link would keep opening.
it("opts share reads out of the framework's fetch cache before any provider exists", () => {
  const deps = getShareDeps();
  deps.providerForUser("owner");
  expect(calls).toEqual(["noStore", "owner", "forUser"]);
});
