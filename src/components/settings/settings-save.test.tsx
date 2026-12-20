// @vitest-environment jsdom
/** A settings save the server refuses is never silent on the page. */
import React from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "@/core/entities";

const update = vi.hoisted(() => vi.fn());
const showNotice = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/repos", () => ({ settingsRepo: { update, read: vi.fn(), get: vi.fn(async () => undefined) } }));
vi.mock("@/lib/data/use-live-query", () => ({ useLiveQuery: () => DEFAULT_SETTINGS }));
vi.mock("@/components/app/app-chrome-provider", () => ({ useAppChrome: () => ({ dataMode: "local", showNotice }) }));
vi.mock("next-themes", () => ({ useTheme: () => ({ setTheme: vi.fn() }) }));
vi.mock("@/components/settings/dunning-tax-cards", () => ({ DunningCard: () => null, LateFeeCurrencyHint: () => null, StripeCard: () => null, StripeConnectCard: () => null, TaxCard: () => null }));
vi.mock("@/components/settings/financial-grants-card", () => ({ FinancialGrantsCard: () => null }));
import { SettingsContent } from "./settings-content";

beforeAll(() => { Element.prototype.scrollIntoView = () => {}; Element.prototype.hasPointerCapture = () => false; });
afterEach(() => { cleanup(); update.mockReset(); showNotice.mockReset(); });

it("says why a default-currency change was not saved, in the server's words", async () => {
  update.mockRejectedValue(new Error("These settings changed since you read them. Nothing was saved."));
  render(<SettingsContent />);
  const currency = screen.getAllByRole("combobox").find((box) => box.textContent?.startsWith("USD"))!;
  fireEvent.keyDown(currency, { key: "ArrowDown" });
  fireEvent.keyDown(await screen.findByRole("option", { name: /^EUR/ }), { key: "Enter" });
  await waitFor(() => expect(update).toHaveBeenCalledWith({ invoice: { ...DEFAULT_SETTINGS.invoice, defaultCurrency: "EUR" } }));
  await waitFor(() => expect(showNotice).toHaveBeenCalledWith("These settings changed since you read them. Nothing was saved."));
});
