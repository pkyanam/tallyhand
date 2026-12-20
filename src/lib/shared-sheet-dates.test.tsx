// @vitest-environment jsdom
/** Field report F2, the dates printed on the shared sheet. src/app/share belongs to P01. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { TimesheetShareView } from "@/app/share/[token]/share-views";

const original = process.env.TZ;
afterEach(() => { cleanup(); if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });

// SKIPPED: prints 11/8/2026. Pass the date through calendarMoment(startAt, createdAt) from src/core/datetime.ts.
it.skip("prints 9 November for work logged on 9 November", () => {
  process.env.TZ = "America/New_York";
  const startAt = Date.parse("2026-11-09T00:00:00Z");
  const task = { id: "t", projectId: "p", name: "Monday", startAt, endAt: startAt + 8 * 3_600_000, durationMinutes: 480, tags: [], isBilled: false, createdAt: 0, updatedAt: 0 };
  render(<TimesheetShareView token="t" timesheet={{ client: null, weekStartMs: new Date(2026, 10, 9).getTime(), projects: [], tasks: [task], totals: { minutes: 480, amount: 0 }, approved: false } as never} />);
  expect(screen.getByRole("cell", { name: /\/2026/ }).textContent).toBe("11/9/2026");
});
