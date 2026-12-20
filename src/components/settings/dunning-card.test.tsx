// @vitest-environment jsdom
/** What the settings page says and saves about late fees. */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DEFAULT_SETTINGS, type Invoice, type Settings } from "@/core/entities";

const update = vi.hoisted(() => vi.fn());
const invoices = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@/lib/db/repos", () => ({ clientRepo: {}, invoiceRepo: {}, settingsRepo: { update } }));
vi.mock("@/lib/data/use-live-query", () => ({ useLiveQuery: () => invoices.list }));
import { DunningCard } from "./dunning-tax-cards";

const DAY = 86_400_000;
const page = (lateFee: Partial<Settings["dunning"]["lateFee"]>) => render(<DunningCard settings={{ ...DEFAULT_SETTINGS,
  dunning: { ...DEFAULT_SETTINGS.dunning, lateFee: { ...DEFAULT_SETTINGS.dunning.lateFee, ...lateFee } } }} />);
const box = () => screen.getByRole("checkbox", { name: "Apply late fees" });
beforeEach(() => { update.mockReset(); invoices.list = []; });
afterEach(cleanup);

describe("late fees in settings", () => {
  it("shows fees saved before they worked as paused, and how to start them", () => {
    page({ enabled: true });
    expect(box().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/Late fees are paused.*tick this box to start/)).toBeTruthy();
    fireEvent.click(box());
    expect(update).toHaveBeenCalledWith({ dunning: { lateFee: { enabled: true } } });
  });

  it("shows since when fees apply, and turns them off", () => {
    page({ enabled: true, appliesFrom: Date.UTC(2027, 0, 1), currency: "USD" });
    expect(box().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/^On\. Only fees that fall due after/)).toBeTruthy();
    fireEvent.click(box());
    expect(update).toHaveBeenCalledWith({ dunning: { lateFee: { enabled: false } } });
  });

  it("clears the cap when the field is emptied, and saves nothing when it already was", () => {
    page({ enabled: true, appliesFrom: 1, currency: "USD", maxTotal: 50 });
    const cap = screen.getByLabelText(/Maximum total fees/);
    fireEvent.change(cap, { target: { value: "" } });
    fireEvent.blur(cap);
    expect(update).toHaveBeenCalledWith({ dunning: { lateFee: { maxTotal: null } } });
    cleanup(); update.mockReset();
    page({ enabled: true, appliesFrom: 1, currency: "USD" });
    fireEvent.blur(screen.getByLabelText(/Maximum total fees/));
    expect(update).not.toHaveBeenCalled();
  });

  it("shows amounts in the currency they were turned on in, and says so when the default has changed", () => {
    page({ enabled: true, appliesFrom: 1, type: "flat", amount: 2000, currency: "INR" });
    expect(screen.getByText("Amount (INR)")).toBeTruthy();
    expect(screen.getByText(/amounts are in INR, and your default currency is now USD\. Only invoices in INR are charged\./)).toBeTruthy();
    cleanup();
    page({ enabled: false, type: "flat", amount: 2000 });
    expect(screen.getByText("Amount (USD)")).toBeTruthy();
    expect(screen.queryByText(/default currency is now/)).toBeNull();
  });

  it("lets the terms be checked before fees are turned on", () => {
    page({ enabled: false });
    expect((screen.getByLabelText(/Maximum total fees/) as HTMLInputElement).disabled).toBe(false);
  });

  it("previews what a run would do, with the reason for what it would skip", () => {
    const dueDate = Date.now() - 45 * DAY;
    invoices.list = [{ id: "i", clientId: "c", invoiceNumber: "SYN-1", status: "sent", issueDate: dueDate, dueDate, createdAt: dueDate, updatedAt: dueDate, subtotal: 100, total: 100, lineItems: [] } satisfies Invoice];
    page({ enabled: true });
    expect(screen.getByText("SYN-1")).toBeTruthy();
    expect(screen.getByText(/The 7-day reminder fell due/)).toBeTruthy();
    expect(screen.getByText(/terms were saved before fees worked here\. Check them/)).toBeTruthy();
    expect(screen.queryByText(/fee due/)).toBeNull();
  });
});
