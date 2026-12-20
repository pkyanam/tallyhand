/** Field report F4 in the web app's ledger export. src/lib/ledger-export.ts is outside P02. */
import { expect, it } from "vitest";
import { exportTasksCsv } from "./ledger-export";

// SKIPPED: the export writes a running timer as 0 minutes. Show "running" (or leave it out and say so).
it.skip("does not export a running timer as a finished zero-minute entry", () => {
  const timer = { id: "t", projectId: "p", name: "Overnight", startAt: 1_000, endAt: 0, durationMinutes: 0, tags: [], isBilled: false, createdAt: 0, updatedAt: 0 };
  expect(exportTasksCsv([{ task: timer } as never])).toMatch(/running/i);
});
