// @vitest-environment jsdom
/** What the settings page says and saves about late fees. */
import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { settlePlan } from "@/core/dunning";
import { DEFAULT_SETTINGS, type Invoice, type Settings } from "@/core/entities";
import { saveSettings, settingsRevision } from "@/core/settings";
import type { SettingsPatch } from "@/core/storage";

const update = vi.hoisted(() => vi.fn());
const invoices = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@/lib/db/repos", () => ({ clientRepo: {}, invoiceRepo: {}, settingsRepo: { update } }));
vi.mock("@/lib/data/use-live-query", () => ({ useLiveQuery: () => invoices.list }));
import { DunningCard, LateFeeCurrencyHint } from "./dunning-tax-cards";

const DAY = 86_400_000;
const page = (lateFee: Partial<Settings["dunning"]["lateFee"]>) => render(<DunningCard settings={{ ...DEFAULT_SETTINGS,
  dunning: { ...DEFAULT_SETTINGS.dunning, lateFee: { ...DEFAULT_SETTINGS.dunning.lateFee, ...lateFee } } }} />);
const box = () => screen.getByRole("checkbox", { name: "Apply late fees" });
beforeEach(() => { update.mockReset(); invoices.list = []; });
afterEach(cleanup);

const field = (name: RegExp) => screen.getByLabelText(name) as HTMLInputElement;
const type = (name: RegExp, value: string) => fireEvent.change(field(name), { target: { value } });
const choose = async (list: string, option: RegExp) => {
  fireEvent.keyDown(screen.getByRole("combobox", { name: list }), { key: "ArrowDown" });
  fireEvent.keyDown(await screen.findByRole("option", { name: option }), { key: "Enter" });
};
const saveButton = () => screen.queryByRole("button", { name: "Save late-fee terms" }) as HTMLButtonElement | null;
const DEFAULT_TERMS = { type: "percent", amount: 1.5, graceDays: 30, recurring: "monthly", maxTotal: null };
beforeAll(() => { Element.prototype.scrollIntoView = () => {}; Element.prototype.hasPointerCapture = () => false; });

describe("late fees in settings", () => {
  it("shows fees saved before they worked as paused, and turns them on with every term on screen", async () => {
    page({ enabled: true });
    expect(box().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/Late fees are paused.*tick this box to start/)).toBeTruthy();
    expect(screen.getByText("If you turn late fees on: Overdue invoices are charged 1.5% of the invoice total, every 30 days, after 30 grace days, with no maximum.")).toBeTruthy();
    fireEvent.click(box());
    // Paused terms are stored as on: the page switches them off, then on.
    await waitFor(() => expect(update.mock.calls).toEqual([[{ dunning: { lateFee: { enabled: false } } }], [{ revision: expect.any(String), dunning: { lateFee: { enabled: true, ...DEFAULT_TERMS } } }]]));
  });

  it("shows since when fees apply, and turns them off", () => {
    page({ enabled: true, appliesFrom: Date.UTC(2027, 0, 1), currency: "USD" });
    expect(box().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/^On\. Only fees that fall due after/)).toBeTruthy();
    expect(saveButton()).toBeNull();
    fireEvent.click(box());
    expect(update).toHaveBeenCalledWith({ dunning: { lateFee: { enabled: false } } });
  });

  it("saves nothing when only the type is changed: the number must be entered again", async () => {
    page({ enabled: true, appliesFrom: 1, type: "flat", amount: 2000, recurring: "once", graceDays: 5, currency: "INR" });
    await choose("Late fee type", /Percent/);
    expect(field(/Rate \(%\)/).value).toBe("");
    expect(screen.getByText("Enter the rate, in percent.")).toBeTruthy();
    expect(saveButton()!.disabled).toBe(true);
    type(/Rate/, "2000");
    expect(screen.getByText(/more than 50%, which is taken for a mistake/)).toBeTruthy();
    expect(saveButton()!.disabled).toBe(true);
    type(/Rate/, "5");
    expect(screen.getByText("If you save: Overdue invoices are charged 5% of the invoice total, once, after 5 grace days, with no maximum.")).toBeTruthy();
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(saveButton()!);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ revision: expect.any(String), dunning: { lateFee: { type: "percent", amount: 5 } } }));
  });

  it("restores the stored number when the type is put back, or on Cancel", async () => {
    page({ enabled: true, appliesFrom: 1, type: "flat", amount: 2000, currency: "INR" });
    await choose("Late fee type", /Percent/);
    await choose("Late fee type", /Flat/);
    expect(field(/Amount \(INR\)/).value).toBe("2000");
    expect(saveButton()).toBeNull();
    type(/Amount/, "3");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(field(/Amount \(INR\)/).value).toBe("2000");
    expect(update).not.toHaveBeenCalled();
  });

  it("clears the cap when the field is emptied", async () => {
    page({ enabled: true, appliesFrom: 1, currency: "USD", maxTotal: 50 });
    type(/Maximum total fees/, "");
    fireEvent.click(saveButton()!);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ revision: expect.any(String), dunning: { lateFee: { maxTotal: null } } }));
  });

  it("shows amounts in the currency they were turned on in, and says so when the default has changed", () => {
    page({ enabled: true, appliesFrom: 1, type: "flat", amount: 2000, currency: "INR" });
    expect(screen.getByText("Amount (INR)")).toBeTruthy();
    expect(screen.getByText(/^Overdue invoices in INR are charged INR 2000\.00/)).toBeTruthy();
    expect(screen.getByText(/amounts are in INR, and your default currency is now USD\. Only invoices in INR are charged\./)).toBeTruthy();
    cleanup();
    page({ enabled: false, type: "flat", amount: 2000 });
    expect(screen.getByText("Amount (USD)")).toBeTruthy();
    expect(screen.queryByText(/default currency is now/)).toBeNull();
    cleanup();
    page({ enabled: false, type: "flat", amount: 2000, currency: "INR" });
    expect(screen.getByText(/were entered in INR, and your default currency is now USD\. Enter them again in USD/)).toBeTruthy();
    expect(screen.getByText("Late fees can be turned on once every amount is entered or confirmed in USD.")).toBeTruthy();
  });

  it("says beside the default currency that late-fee amounts do not follow it", () => {
    const hint = (lateFee: object) => render(<LateFeeCurrencyHint settings={{ ...DEFAULT_SETTINGS, dunning: { ...DEFAULT_SETTINGS.dunning, lateFee: { ...DEFAULT_SETTINGS.dunning.lateFee, ...lateFee } } }} />).container.textContent;
    expect(hint({ type: "flat", currency: "INR" })).toMatch(/stay in INR if you change this/);
    expect([hint({ type: "percent", currency: "INR" }), hint({ type: "flat" })]).toEqual(["", ""]);
  });

  describe("with amounts nobody confirmed in today's currency", () => {
    /** The real merge and fee rules behind the page: flat 2,000 in rupees, fees off, default now USD. */
    const live = (lateFee: object) => {
      const state = { settings: { ...DEFAULT_SETTINGS, dunning: { ...DEFAULT_SETTINGS.dunning,
        lateFee: { enabled: false, type: "flat", amount: 2000, graceDays: 5, recurring: "once", ...lateFee } } } as Settings };
      const view = render(<DunningCard settings={state.settings} />);
      update.mockImplementation(async (patch: SettingsPatch) => {
        state.settings = await saveSettings(state.settings, patch, Date.UTC(2027, 0, 1));
        view.rerender(<DunningCard settings={state.settings} />);
        return state.settings;
      });
      const dueDate = Date.UTC(2027, 1, 1);
      const invoice: Invoice = { id: "i", clientId: "c", invoiceNumber: "S", status: "sent", issueDate: dueDate, dueDate, createdAt: 1, updatedAt: 1, currency: "USD", subtotal: 150, total: 150, lineItems: [] };
      return {
        total: () => settlePlan(invoice, state.settings, { now: dueDate + 8 * DAY, firstRunAt: 0, payment: "none" }).invoice.total,
        lateFee: () => state.settings.dunning.lateFee,
        agent: (change: object) => act(async () => { await update({ revision: await settingsRevision(state.settings), dunning: { lateFee: change } }); }),
      };
    };
    const confirm = () => screen.queryByRole("button", { name: "Use these amounts in USD" });
    const disabled = () => (box() as HTMLButtonElement).disabled;

    it.each([["in rupees", { currency: "INR" }], ["before currencies were recorded", {}]])("cannot be turned on by ticking the box when entered %s", async (_when, stored) => {
      const workspace = live(stored);
      fireEvent.click(box());
      await act(async () => {});
      expect([workspace.total(), disabled()]).toEqual([150, true]);
      expect(screen.queryByText(/are charged \$2000\.00/)).toBeNull();
      // Asking for exactly this amount in dollars is possible, but takes its own step.
      fireEvent.click(confirm()!);
      expect(screen.getByText(/^If you turn late fees on: Overdue invoices in USD are charged \$2000\.00/)).toBeTruthy();
      expect(workspace.total()).toBe(150);
      fireEvent.click(box());
      await waitFor(() => expect(workspace.lateFee()).toMatchObject({ enabled: true, currency: "USD" }));
    });

    it.each([["in rupees", { currency: "INR" }], ["before currencies were recorded", {}]])("stay unconfirmed when only the grace days are saved, entered %s", async (_when, stored) => {
      const workspace = live(stored);
      type(/Grace period/, "4");
      fireEvent.click(saveButton()!);
      await waitFor(() => expect(workspace.lateFee().graceDays).toBe(4));
      expect(update).toHaveBeenCalledWith({ revision: expect.any(String), dunning: { lateFee: { graceDays: 4 } } });
      expect([workspace.lateFee().currency, disabled(), confirm() !== null]).toEqual([(stored as { currency?: string }).currency, true, true]);
      await expect(workspace.agent({ enabled: true })).rejects.toThrow();
      expect(workspace.total()).toBe(150);
    });

    it("can be turned on once every amount is entered again", async () => {
      const workspace = live({ currency: "INR", maxTotal: 9000 });
      type(/Amount \(USD\)/, "20");
      expect(disabled()).toBe(true); // the maximum is still in rupees
      type(/Maximum total fees/, "100");
      expect([disabled(), confirm()]).toEqual([false, null]);
      fireEvent.click(box());
      await waitFor(() => expect(workspace.total()).toBe(170));
      expect(workspace.lateFee()).toMatchObject({ currency: "USD", maxTotal: 100 });
    });

    it("says nothing about currency for a plain percentage", () => {
      live({ type: "percent", amount: 5 });
      expect([disabled(), confirm()]).toEqual([false, null]);
    });
  });

  it("says why late fees are off after a restore", () => {
    render(<DunningCard settings={{ ...DEFAULT_SETTINGS, restoredAt: Date.UTC(2027, 0, 2), dunning: { ...DEFAULT_SETTINGS.dunning,
      lateFee: { ...DEFAULT_SETTINGS.dunning.lateFee, enabled: false } } }} />);
    expect(screen.getByText(/Late fees were turned off when this workspace was restored from a backup/)).toBeTruthy();
  });

  it("stops and says so when switching paused terms off fails, instead of sending the rest", async () => {
    update.mockRejectedValueOnce(new Error("synthetic"));
    page({ enabled: true });
    fireEvent.click(box());
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be saved/);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ dunning: { lateFee: { enabled: false } } });
  });

  it("says when a change could not be saved, and keeps what was typed", async () => {
    update.mockRejectedValue(new Error("synthetic"));
    page({ enabled: true, appliesFrom: 1, currency: "USD" });
    type(/Rate/, "3");
    fireEvent.click(saveButton()!);
    expect((await screen.findByRole("alert")).textContent).toMatch(/nothing has changed/);
    expect(field(/Rate/).value).toBe("3");
  });

  it("turns reminders on with the revision of the settings on screen, and off without one", async () => {
    const shown = (enabled: boolean) => ({ ...DEFAULT_SETTINGS, dunning: { ...DEFAULT_SETTINGS.dunning, enabled,
      lateFee: { ...DEFAULT_SETTINGS.dunning.lateFee, enabled: true, appliesFrom: 1, currency: "USD" } } });
    const view = render(<DunningCard settings={shown(false)} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Enable dunning" }));
    // Fees are on, so reminders on is when charging starts: the server needs to know what the page showed.
    const revision = await settingsRevision(shown(false));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ revision, dunning: { enabled: true } }));
    update.mockReset();
    view.rerender(<DunningCard settings={shown(true)} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Enable dunning" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ dunning: { enabled: false } }));
  });

  it("cannot be turned on with a stored percentage that is taken for a mistake", async () => {
    page({ enabled: true, type: "percent", amount: 2000 });
    expect((box() as HTMLButtonElement).disabled).toBe(true);
    // It does not stop the other terms from being saved.
    type(/Grace period/, "4");
    fireEvent.click(saveButton()!);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ revision: expect.any(String), dunning: { lateFee: { graceDays: 4 } } }));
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
