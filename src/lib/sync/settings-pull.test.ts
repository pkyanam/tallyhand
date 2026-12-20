// @vitest-environment jsdom
/** A newer settings snapshot from the server is applied in the browser, even one that turns late fees on. */
import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { lateFeesOn } from "@/core/dunning";
import { settingsRepo } from "@/lib/db/repos";
import { applyRemoteSettings, type SyncResult } from "./engine";
import type { RemoteSnapshot } from "./merge";

it("applies a snapshot with late fees on over local settings with them off, instead of stalling every pull", async () => {
  const local = await settingsRepo.get();
  expect(lateFeesOn(local.dunning.lateFee)).toBe(false);
  const entity = { ...local, dunning: { ...local.dunning, enabled: true, lateFee: { ...local.dunning.lateFee, enabled: true, appliesFrom: 5, currency: "USD" } } };
  const result: SyncResult = { status: "ok" };
  const snapshot = { entityType: "setting", entityId: "settings", deleted: false, updatedAt: Date.now(), entity } as unknown as RemoteSnapshot;
  await applyRemoteSettings(undefined as never, [snapshot], "user-sync-test", result);
  expect(result.applied).toBe(1);
  expect(lateFeesOn((await settingsRepo.get()).dunning.lateFee)).toBe(true);
});
