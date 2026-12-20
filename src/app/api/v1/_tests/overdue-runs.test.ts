// @vitest-environment node
/**
 * What a reminder run may do to an invoice. The rule behind every case: a run
 * never changes what a client owes in a way the customer did not ask for, and
 * never asks for money that has already been paid.
 */
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type Invoice } from "@/core/entities";
import { current, DAY, DUE, HOUR, openWorkspace, START, type RunBody, type Workspace } from "./overdue-fixture";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../../../../cli/src/mcp.js";
import { TallyhandClient } from "../../../../../cli/src/client.js";
import { dispatchWorkspaceApi } from "@/server/internal-api";
import { TEST_TOKEN } from "./helpers";

vi.mock("@/server/provider", async (real) => ({ ...(await real<object>()), getServerProvider: () => current.provider }));

const reasons = (report: RunBody, id: string) => report.invoices.find((i) => i.invoiceId === id)?.skipped.map((s) => s.reason) ?? [];
/** The first fee falls due once the due day and the grace days are over everywhere: see firstLateFeeAt. */
const feeDue = (graceDays: number) => DUE + 1.5 * DAY + graceDays * DAY;

describe.each(["convex", "sqlite"] as const)("overdue runs on %s", (kind) => {
  let w: Workspace;
  beforeEach(async () => { w = await openWorkspace(kind); });
  afterEach(() => w.close());
  const total = async (id: string) => (await w.invoice(id)).total;

  describe("payments", () => {
    it("marks an invoice paid when a run touched it after checkout opened, and never charges it", async () => {
      await w.settings({ dunning: { reminderDays: [7, 14] } });
      const id = await w.sent(100);
      w.at(DUE + HOUR); await w.run();
      w.at(DUE + 7 * DAY - HOUR);
      const checkout = await w.checkout(id);
      w.at(DUE + 8 * DAY); await w.run();
      await w.pay(checkout);
      expect(await w.invoice(id)).toMatchObject({ status: "paid", total: 100 });
      await w.fees();
      w.at(DUE + 45 * DAY);
      expect((await w.run()).lateFees).toEqual([]);
      expect(await w.invoice(id)).toMatchObject({ status: "paid", total: 100 });
    });

    it("lets a client pay an invoice that already has reminders on it", async () => {
      const id = await w.sent(100);
      w.at(DUE + HOUR); await w.run();
      w.at(DUE + 8 * DAY); await w.run();
      expect((await w.invoice(id)).reminderLog).toHaveLength(1);
      await w.pay(await w.checkout(id));
      expect((await w.invoice(id)).status).toBe("paid");
    });

    it("collects the fee too when checkout opens after it was added", async () => {
      await w.fees();
      const id = await w.sent(100);
      w.at(feeDue(5)); await w.run();
      const checkout = await w.checkout(id);
      expect(checkout.invoice.money.minorUnits).toBe(12500);
      await w.pay(checkout);
      expect(await w.invoice(id)).toMatchObject({ status: "paid", total: 125 });
    });

    it.each(["prepare", "checkout"] as const)("leaves an invoice alone while its client is paying (%s), and picks it up after the checkout expires", async (step) => {
      await w.fees();
      const id = await w.sent(100);
      w.at(DUE + HOUR); await w.run();
      w.at(feeDue(5) - HOUR);
      const attempt = await w[step](id), before = await w.invoice(id);
      w.at(feeDue(5) + 2 * DAY);
      const report = await w.run();
      expect(reasons(report, id)).toEqual(["payment_in_progress"]);
      // It must not promise that this ends by itself: that takes news from the payment provider.
      expect(report.invoices[0].skipped[0].message).toMatch(/Until it does, every run skips this invoice/);
      expect(await w.invoice(id)).toEqual(before);
      if (step === "prepare") return;
      await w.expire(attempt);
      await w.run();
      expect(await w.invoice(id)).toMatchObject({ total: 125, reminderLog: [{ reminderDay: 7 }] });
    });

    it("never charges an invoice with a recorded payment, even when it could not be marked paid", async () => {
      await w.fees();
      const id = await w.sent(100);
      const checkout = await w.checkout(id);
      await w.provider.updateInvoice(id, { status: "draft" }); // the customer revises it meanwhile
      await w.pay(checkout);
      await w.provider.markInvoiceSent(await w.invoice(id));
      const before = await w.invoice(id);
      expect(before.status).toBe("sent");
      w.at(feeDue(5) + DAY);
      expect(reasons(await w.run(), id)).toEqual(["payment_recorded"]);
      expect(await w.invoice(id)).toEqual(before);
    });

    it("marks the invoice paid when the payment is confirmed after its checkout was given up and a reminder recorded", async () => {
      const id = await w.sent(100);
      w.at(DUE + HOUR); await w.run();
      const checkout = await w.checkout(id);
      await w.expire(checkout);
      w.at(DUE + 8 * DAY); await w.run();
      expect((await w.invoice(id)).reminderLog).toHaveLength(1);
      await w.pay(checkout);
      expect(await w.invoice(id)).toMatchObject({ status: "paid", total: 100 });
    });

    it("adds no further fee when such a late payment arrives after a fee was added", async () => {
      await w.fees({ recurring: "monthly" });
      const id = await w.sent(100), checkout = await w.checkout(id);
      await w.expire(checkout);
      w.at(feeDue(5)); await w.run();
      await w.pay(checkout); // $100 of $125
      w.at(feeDue(5) + 40 * DAY);
      expect(reasons(await w.run(), id)).toEqual(["payment_recorded"]);
      expect(await w.invoice(id)).toMatchObject({ status: "sent", total: 125 });
    });

    it("never charges an invoice with manual payment evidence", async () => {
      await w.fees();
      const id = await w.sent(100);
      await w.store.recordManualEvidence({ workspace: { userId: "local", workspaceId: "local" }, invoiceId: id, money: { currency: "USD", minorUnits: 100 },
        actor: { kind: "owner", id: "local" }, note: "synthetic", recordedAt: Date.now() } as Parameters<typeof w.store.recordManualEvidence>[0]);
      w.at(feeDue(5) + DAY);
      expect(reasons(await w.run(), id)).toEqual(["payment_recorded"]);
      expect(await total(id)).toBe(100);
    });

    it("keeps fees and payments apart when a run, a checkout and a payment arrive together", async () => {
      await w.fees();
      const ids = [await w.sent(100), await w.sent(100), await w.sent(100)];
      w.at(feeDue(5) - HOUR);
      const open = await w.checkout(ids[0]);
      w.at(feeDue(5) + HOUR);
      await Promise.all([w.pay(open), w.run(), w.run(), w.checkout(ids[1]).catch(() => null)]);
      await Promise.all([w.run(), w.checkout(ids[2]).catch(() => null)]);
      expect(await w.invoice(ids[0])).toMatchObject({ status: "paid", total: 100 });
      for (const id of ids.slice(1)) {
        const invoice = await w.invoice(id);
        expect([100, 125]).toContain(invoice.total);
        expect(invoice.lateFeeApplications ?? []).toHaveLength(invoice.total === 125 ? 1 : 0);
        // Whatever won, the client is asked for exactly what the invoice says.
        await w.pay(await w.checkout(id));
        expect(await w.invoice(id)).toMatchObject({ status: "paid", total: invoice.total });
      }
    });
  });

  describe("late fees", () => {
    it("adds one monthly fee, not one per run, to an invoice that is long overdue", async () => {
      await w.fees({ type: "percent", amount: 1.5, graceDays: 30, recurring: "monthly" });
      const id = await w.sent(1000);
      for (let hour = 0; hour < 4; hour++) { w.at(DUE + 130 * DAY + hour * HOUR); await w.run(); }
      expect(await total(id)).toBe(1015);
      w.at(DUE + 131 * DAY);
      expect(reasons(await w.run(), id)).toEqual(["before_first_run", "before_first_run", "before_first_run", "month_missed", "already_charged"]);
    });

    it("charges a one-time fee once ever, also after the invoice is revised and sent again", async () => {
      await w.fees();
      const id = await w.sent(100);
      w.at(feeDue(5)); await w.run();
      expect(await total(id)).toBe(125);
      await w.provider.updateInvoice(id, { status: "draft" });
      await w.provider.markInvoiceSent(await w.invoice(id));
      for (const days of [1, 40, 400]) { w.at(feeDue(5) + days * DAY); await w.run(); }
      expect(await w.invoice(id)).toMatchObject({ total: 125, subtotal: 125, lateFeeApplications: [{ appliedAt: feeDue(5), amount: 25 }] });
    });

    it("charges a monthly fee once in each 30 days with a daily job, on the original amount", async () => {
      await w.fees({ type: "percent", amount: 10, graceDays: 2, recurring: "monthly" });
      const id = await w.sent(100);
      for (let d = 0; d < 100; d++) { w.at(DUE + d * DAY + 9 * HOUR); await w.run(); }
      const invoice = await w.invoice(id);
      expect(invoice.lateFeeApplications?.map((f) => [Math.round((f.appliedAt - DUE) / DAY), f.amount])).toEqual([[4, 10], [34, 10], [64, 10], [94, 10]]);
      expect(invoice.total).toBe(140);
      expect(invoice.lineItems).toHaveLength(5);
    });

    it("changes nothing the second time, not even the workspace revision", async () => {
      await w.fees({ recurring: "monthly" });
      const id = await w.sent(100);
      w.at(DUE + HOUR); await w.run();
      w.at(feeDue(5) + 3 * DAY); await w.run();
      const after = await w.invoice(id);
      const revision = () => w.convex?.run((ctx) => ctx.db.query("workspaceRevisions").first());
      const before = await revision();
      const again = await w.run();
      expect([again.reminders, again.lateFees, again.invoices[0].remindersRecorded, again.invoices[0].lateFee]).toEqual([[], [], [], 0]);
      expect(await w.invoice(id)).toEqual(after);
      expect(await revision()).toEqual(before);
    });

    it("waits until the due day and every grace day are over", async () => {
      await w.fees({ graceDays: 0 });
      const midnight = await w.sent(100), withTime = await w.sent(100, { dueDate: DUE + 5 * HOUR }); // midnight in New York
      w.at(DUE + 1.5 * DAY - 1);
      expect((await w.run()).lateFees.map((f) => f.invoiceId)).toEqual([withTime]);
      w.at(DUE + 1.5 * DAY);
      expect((await w.run()).lateFees.map((f) => f.invoiceId)).toEqual([midnight]);
    });

    it("stops exactly at the maximum total", async () => {
      await w.fees({ amount: 20, recurring: "monthly", maxTotal: 50 });
      const id = await w.sent(100);
      for (let month = 0; month < 5; month++) { w.at(feeDue(5) + month * 30 * DAY); await w.run(); }
      expect((await w.invoice(id)).lateFeeApplications?.map((f) => f.amount)).toEqual([20, 20, 10]);
      expect(await total(id)).toBe(150);
      w.at(feeDue(5) + 150 * DAY);
      expect(reasons(await w.run(), id)).toContain("cap_reached");
    });

    it("applies changed terms only to fees that fall due afterwards, a month after the last one", async () => {
      await w.fees({ graceDays: 30, recurring: "monthly" });
      const id = await w.sent(100);
      w.at(feeDue(30)); await w.run();
      w.at(feeDue(30) + DAY);
      await w.settings({ dunning: { lateFee: { graceDays: 5, amount: 40 } } });
      for (let d = 1; d < 30; d++) { w.at(feeDue(30) + d * DAY); await w.run(); }
      expect(await total(id)).toBe(125);
      w.at(feeDue(30) + 35 * DAY); await w.run();
      expect(await total(id)).toBe(165);
    });

    it("does not charge an invoice for days before it was last sent", async () => {
      await w.fees();
      w.at(DUE + 60 * DAY);
      const id = await w.sent(100); // forgotten, then sent two months late
      w.at(DUE + 61 * DAY);
      expect(reasons(await w.run(), id)).toContain("before_last_change");
      expect(await total(id)).toBe(100);
    });

    it("skips an amount of money on an invoice in another currency, and still charges a percentage", async () => {
      await w.fees();
      const id = await w.sent(100, { currency: "EUR" });
      w.at(feeDue(5));
      expect(reasons(await w.run(), id)).toEqual(expect.arrayContaining(["other_currency"]));
      expect(await total(id)).toBe(100);
      w.at(START);
      await w.settings({ dunning: { lateFee: { type: "percent", amount: 3 } } });
      w.at(feeDue(5)); await w.run();
      expect(await total(id)).toBe(103);
    });
  });

  describe("a late-fee type changed on its own", () => {
    const type = (value: "flat" | "percent", more: object = {}) => ({ dunning: { lateFee: { type: value, ...more } } });

    it.each([["percent"], ["percent", "flat"]] as const)("never gives the stored number a new meaning (%s %s)", async (...clicks) => {
      await w.settings({ invoice: { defaultCurrency: "INR" } });
      await w.fees({ amount: 2000 });
      await w.settings({ invoice: { defaultCurrency: "USD" } });
      const usd = await w.sent(150, { currency: "USD" }), inr = await w.sent(90_000, { currency: "INR" });
      const before = (await w.provider.getSettings()).dunning;
      // Refused whoever asks: an older page or script straight to storage, or the API.
      for (const click of clicks) if (click !== before.lateFee.type) await expect(w.settings(type(click))).rejects.toThrow();
      const refused = await w.patchSettings(type("percent"));
      expect(refused).toMatchObject({ status: 400, message: expect.stringMatching(/stands at 2000.*send the new amount together with the type/i) });
      expect(await w.patchSettings(type("percent"), "?dry_run=true")).toMatchObject({ status: 400 });
      expect((await w.provider.getSettings()).dunning).toEqual(before);
      w.at(feeDue(5) + DAY); await w.run();
      expect([await total(usd), await total(inr)]).toEqual([150, 92_000]);
    });

    it("is accepted with its own amount, and applies only to fees that fall due afterwards", async () => {
      await w.settings({ invoice: { defaultCurrency: "INR" } });
      await w.fees({ amount: 2000 });
      await w.settings({ invoice: { defaultCurrency: "USD" } });
      const early = await w.sent(200, { currency: "USD" });
      w.at(feeDue(5) + DAY);
      expect((await w.patchSettings(type("percent", { amount: 5 }))).status).toBe(200);
      const late = await w.sent(200, { currency: "USD", dueDate: DUE + 20 * DAY });
      w.at(feeDue(25) + DAY); await w.run();
      expect([await total(early), await total(late)]).toEqual([200, 210]);
      // A flat amount given now is in today's default currency, which is what the page shows beside it.
      expect((await w.patchSettings(type("flat", { amount: 25 }))).status).toBe(200);
      expect((await w.provider.getSettings()).dunning.lateFee).toMatchObject({ type: "flat", amount: 25, currency: "USD" });
    });

    it("is refused while fees are off or paused too, so the number is never carried over unseen", async () => {
      await w.settings({ dunning: { lateFee: { type: "flat", amount: 40 } } });
      expect((await w.patchSettings(type("percent"))).status).toBe(400);
      expect((await w.patchSettings(type("flat"))).status).toBe(200); // no change
    });
  });

  describe("a save based on settings read before they changed", () => {
    type Read = Awaited<ReturnType<typeof w.readSettings>> & { revision?: string };
    const writeBack = (read: Read, withRevision: boolean) => {
      const lateFee = { ...read.dunning.lateFee };
      delete lateFee.appliesFrom;
      return w.rawPatchSettings({ dunning: { ...read.dunning, lateFee, reminderDays: [10] }, ...(withRevision ? { revision: read.revision } : {}) });
    };

    it.each([["turned off", false], ["restored", true]] as const)("does not turn fees back on when the customer %s them in between", async (_how, restore) => {
      await w.fees({ type: "percent", amount: 10 });
      const id = await w.sent(150);
      const read = await w.readSettings() as Read;
      expect(read.revision).toMatch(/^[0-9a-f]{16}$/);
      if (restore && w.convex) await w.restore(); else await w.settings({ dunning: { lateFee: { enabled: false } } });
      // Without the revision it read: a save that would start fees must carry one.
      expect(await writeBack(read, false)).toMatchObject({ status: 409, message: expect.stringMatching(/turns late fees on.*revision/i) });
      // With it: the settings changed since.
      expect(await writeBack(read, true)).toMatchObject({ status: 409, message: expect.stringMatching(/changed since you read them.*read them again/i) });
      // A fresh read written back keeps them off, and needs no revision.
      expect((await writeBack(await w.readSettings() as Read, false)).status).toBe(200);
      w.at(feeDue(5) + DAY);
      expect((await w.run()).lateFees).toEqual([]);
      expect(await total(id)).toBe(150);
    });

    it("needs a fresh revision to change terms that are charging, and none for anything else", async () => {
      await w.fees({ amount: 25, recurring: "monthly" });
      const read = await w.readSettings() as Read;
      expect((await w.rawPatchSettings({ dunning: { lateFee: { amount: 30 } } })).status).toBe(409);
      expect((await w.rawPatchSettings({ dunning: { reminderDays: [3] }, tax: { setAsidePercent: 0.2 } })).status).toBe(200);
      // That save changed the settings, so the earlier read is stale now.
      expect((await w.patchSettings({ dunning: { lateFee: { amount: 30 } }, revision: read.revision })).status).toBe(409);
      const fresh = await w.readSettings() as Read;
      const saved = await w.patchSettings({ dunning: { lateFee: { amount: 30 } }, revision: fresh.revision });
      expect(saved.status).toBe(200);
      expect((await w.readSettings() as Read).dunning.lateFee.amount).toBe(30);
      // Turning fees off never needs one.
      expect((await w.rawPatchSettings({ dunning: { lateFee: { enabled: false } } })).status).toBe(200);
    });

    it.each([["10 percent", { type: "percent", amount: 10 }], ["flat 25", {}], ["10 percent capped at 40", { type: "percent", amount: 10, maxTotal: 40 }]] as const)(
      "changes the default currency under %s fees without a revision, and the fees carry on as they were", async (_label, terms) => {
        await w.fees(terms);
        const id = await w.sent(150);
        const before = (await w.readSettings()).dunning.lateFee;
        // As the settings page sends it: the whole invoice group, no revision.
        const { invoice } = await w.readSettings();
        expect(await w.rawPatchSettings({ invoice: { ...invoice, defaultCurrency: "EUR" } })).toMatchObject({ status: 200 });
        // Nothing a run charges changes: a plain percentage only follows the default currency.
        const money = "maxTotal" in terms || !("type" in terms);
        expect((await w.readSettings()).dunning.lateFee).toEqual(money ? before : { ...before, currency: "EUR" });
        w.at(feeDue(5) + DAY);
        const run = await w.run();
        // A plain percentage is charged on any invoice. Amounts of money stay in the currency they were
        // entered in, so this invoice, now in EUR, is not charged, and the run says why.
        if (money) expect(run.notice).toMatch(/late-fee amounts are in USD.*default currency is now EUR/);
        expect(await total(id)).toBe(money ? 150 : 165);
      });

    const TERMS = [["flat 25", {}, 175], ["10 percent", { type: "percent", amount: 10 }, 165], ["10 percent capped at 40", { type: "percent", amount: 10, maxTotal: 40 }, 165]] as const;
    /** The customer turns reminders on from the page, which sends a fresh revision; then the run. */
    const remindersOnThenRun = async (id: string) => {
      expect((await w.patchSettings({ dunning: { enabled: true } })).status).toBe(200);
      w.at(feeDue(5) + DAY);
      await w.run();
      return total(id);
    };
    const remindersOff = () => w.settings({ dunning: { enabled: false } });

    describe.each(TERMS)("while reminders are off, with %s", (_label, terms) => {
      it("refuses an old read written back over fees the customer turned off", async () => {
        await w.fees(terms);
        const id = await w.sent(150);
        const read = await w.readSettings() as Read;
        await w.settings({ dunning: { lateFee: { enabled: false } } });
        await remindersOff();
        expect(await writeBack({ ...read, dunning: { ...read.dunning, enabled: false } }, false)).toMatchObject({ status: 409, message: expect.stringMatching(/turns late fees on/) });
        expect(await remindersOnThenRun(id)).toBe(150);
      });

      it("refuses the whole group read while reminders were already off, once fees were turned off since", async () => {
        await w.fees(terms);
        await remindersOff();
        const id = await w.sent(150);
        const read = await w.readSettings() as Read;
        await w.settings({ dunning: { lateFee: { enabled: false } } });
        expect((await writeBack(read, false)).status).toBe(409);
        expect(await remindersOnThenRun(id)).toBe(150);
      });

      it("refuses old terms written back over the customer's lower ones", async () => {
        await w.fees(terms);
        await remindersOff();
        const id = await w.sent(150);
        const read = await w.readSettings() as Read;
        await w.settings({ dunning: { lateFee: "type" in terms ? { amount: 2 } : { amount: 5, currency: "USD" } } });
        expect((await writeBack(read, false)).status).toBe(409);
        expect(await remindersOnThenRun(id)).toBe("type" in terms ? 153 : 155);
      });

      it("refuses the group written back after a restore", async () => {
        if (!w.convex) return; // a restore needs the Convex functions
        await w.fees(terms);
        await remindersOff();
        const id = await w.sent(150);
        const read = await w.readSettings() as Read;
        await w.restore();
        expect((await writeBack(read, false)).status).toBe(409);
        expect(await remindersOnThenRun(id)).toBe(150);
      });

      it("names the ways that can send a revision, for clients whose own schema refuses it", async () => {
        await w.fees(terms);
        await remindersOff();
        for (const patch of [{ dunning: { enabled: true } }, { dunning: { lateFee: { graceDays: 9 } } }]) {
          const { message } = await w.rawPatchSettings(patch);
          expect(message).toMatch(/settings page.*hosted Tallyhand MCP.*tally settings set/);
        }
      });

      it("needs a revision to turn reminders on while fees are on: that is when charging starts", async () => {
        await w.fees(terms);
        await remindersOff();
        expect(await w.rawPatchSettings({ dunning: { enabled: true } })).toMatchObject({ status: 409, message: expect.stringMatching(/turns reminders on.*late fees/i) });
        // Reminders on while fees are off starts no money, and needs none.
        await w.settings({ dunning: { lateFee: { enabled: false } } });
        expect((await w.rawPatchSettings({ dunning: { enabled: true } })).status).toBe(200);
      });
    });

    it("turns fees on with the revision of a fresh read, and says so in the reply", async () => {
      const read = await w.readSettings() as Read;
      const on = await w.call2settings({ dunning: { lateFee: { enabled: true, type: "flat", amount: 25, currency: "USD" } }, revision: read.revision });
      expect(on).toMatchObject({ status: 200, data: { revision: expect.not.stringMatching(read.revision!), warnings: [expect.stringMatching(/^Saving this turns late fees on/)] } });
    });
  });

  describe("late fees saved before this release, which are paused", () => {
    /** As stored by earlier versions: fees on, nothing saying since when or in which currency. */
    const paused = async (terms: object) => {
      const settings = await w.provider.getSettings();
      await w.storeSettings({ ...settings, dunning: { ...settings.dunning, lateFee: { ...settings.dunning.lateFee, enabled: true, graceDays: 5, recurring: "once", ...terms } } });
      return w.sent(150);
    };

    it("say in the reply to a real save that sending enabled: true again started nothing, through REST and both MCP tools", async () => {
      await paused({ type: "percent", amount: 10 });
      const said = /paused.*enabled: false, then enabled: true/i;
      const rest = await w.call2settings({ dunning: { lateFee: { enabled: true } } });
      expect(rest).toMatchObject({ status: 200, data: { warnings: [expect.stringMatching(said)] } });
      // First in the reply, before the settings and their logo, so a reader that cuts a long reply short still sees it.
      expect(Object.keys(rest.data!)[0]).toBe("warnings");
      vi.stubEnv("APP_BASE_URL", "http://localhost"); // the in-process dispatcher accepts only the app's own address
      const server = createMcpServer(new TallyhandClient({ baseUrl: "http://localhost", token: TEST_TOKEN, fetcher: dispatchWorkspaceApi }));
      const client = new Client({ name: "t", version: "0" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      const tool = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content;
      // The warning is the first thing a tool result says, on its own, before the data.
      for (const content of [await tool("update_settings", { patch: { dunning: { lateFee: { enabled: true } } } }),
        await tool("setup_workspace", { settings: { dunning: { lateFee: { enabled: true } } }, dryRun: false })]) {
        expect(content[0].text).toMatch(new RegExp(`^Warning: .*${said.source}`, "i"));
        expect(content.at(-1)!.text).toMatch(/^\{/);
      }
      // And agents learn about revisions from the tool, not only from a refusal.
      const { tools } = await client.listTools();
      expect(JSON.stringify(tools.find((t) => t.name === "update_settings"))).toMatch(/revision.*get_settings|get_settings.*revision/);
      expect((await w.run()).lateFeeStatus).toBe("paused");
    });

    it("are described the same way by the run's notice", async () => {
      await paused({ type: "percent", amount: 10 });
      expect((await w.run()).notice).toMatch(/tick "Apply late fees" in Settings, or send enabled: false, then enabled: true/);
    });

    it("are not turned on by writing back the group a read returned", async () => {
      const id = await paused({ type: "percent", amount: 10 });
      const { dunning } = await w.readSettings();
      expect((await w.patchSettings({ dunning: { ...dunning, reminderDays: [10] } })).status).toBe(200);
      expect((await w.patchSettings({ dunning: { lateFee: { enabled: true } } })).status).toBe(200);
      w.at(feeDue(5) + DAY);
      expect(await w.run()).toMatchObject({ lateFeeStatus: "paused", lateFees: [] });
      expect((await w.invoice(id)).total).toBe(150);
    });

    it("are turned on by switching them off and on, and the refusal says so", async () => {
      const id = await paused({ type: "percent", amount: 10 });
      const preview = await w.patchSettings({ dunning: { lateFee: { enabled: true } } }, "?dry_run=true");
      expect(preview.warnings).toEqual([expect.stringMatching(/paused.*enabled.*false.*then.*true/i)]);
      expect((await w.patchSettings({ dunning: { lateFee: { enabled: false } } })).status).toBe(200);
      expect((await w.patchSettings({ dunning: { lateFee: { enabled: true } } })).status).toBe(200);
      w.at(feeDue(5) + DAY); await w.run();
      expect((await w.invoice(id)).total).toBe(165);
    });
  });

  describe("a late-fee amount nobody confirmed in today's currency", () => {
    /** Flat 2,000 entered in rupees, fees off, default since changed to USD, and a $150 invoice. */
    const stale = async () => {
      await w.settings({ invoice: { defaultCurrency: "INR" } });
      await w.fees({ amount: 2000 });
      await w.settings({ dunning: { lateFee: { enabled: false } } });
      await w.settings({ invoice: { defaultCurrency: "USD" } });
      return w.sent(150, { currency: "USD" });
    };
    const charged = async (id: string) => { w.at(feeDue(5) + DAY); await w.run(); return total(id); };
    const patch = (lateFee: object) => w.patchSettings({ dunning: { lateFee } });

    it("is not confirmed by sending the same number again, as an older page does when the box is ticked", async () => {
      const id = await stale();
      const same = { enabled: true, type: "flat", amount: 2000, graceDays: 5, recurring: "once", maxTotal: null };
      expect(await patch(same)).toMatchObject({ status: 400, message: expect.stringMatching(/entered in INR.*now USD.*"enabled":true together with "amount" in USD, with "currency":"USD"/) });
      await expect(w.settings({ dunning: { lateFee: same } } as never)).rejects.toThrow();
      expect(await charged(id)).toBe(150);
    });

    it("is not confirmed by saving other terms around it", async () => {
      const id = await stale();
      expect((await patch({ graceDays: 4 })).status).toBe(200);
      expect((await patch({ type: "flat", amount: 2000, graceDays: 3, recurring: "once", maxTotal: null })).status).toBe(200);
      expect((await w.provider.getSettings()).dunning.lateFee).toMatchObject({ graceDays: 3, currency: "INR" });
      expect((await patch({ enabled: true })).status).toBe(400);
      expect(await charged(id)).toBe(150);
    });

    it("is not confirmed when it was stored before currencies were recorded", async () => {
      const id = await stale();
      const settings = await w.provider.getSettings();
      const lateFee = { ...settings.dunning.lateFee };
      delete lateFee.currency;
      await w.storeSettings({ ...settings, dunning: { ...settings.dunning, lateFee } });
      for (const change of [{ enabled: true }, { enabled: true, amount: 2000 }])
        expect(await patch(change)).toMatchObject({ status: 400, message: expect.stringMatching(/not recorded.*"amount" in USD, with "currency":"USD"/) });
      expect((await patch({ graceDays: 4 })).status).toBe(200);
      expect((await patch({ enabled: true })).status).toBe(400);
      expect(await charged(id)).toBe(150);
    });

    it("is confirmed by naming today's currency with every amount, or by entering new ones", async () => {
      const id = await stale();
      expect((await patch({ enabled: true, currency: "USD" })).status).toBe(400); // which amount?
      expect((await patch({ enabled: true, amount: 2000, currency: "INR" })).status).toBe(400); // a tab that still shows INR
      expect((await patch({ enabled: true, amount: 25, currency: "JPY" })).status).toBe(400);
      expect((await patch({ enabled: true, amount: 20, currency: "usd" })).status).toBe(200);
      expect(await charged(id)).toBe(170);
    });

    it("is confirmed by a new number alone, since it was chosen under today's default", async () => {
      const id = await stale();
      expect((await patch({ enabled: true, amount: 30 })).status).toBe(200);
      expect(await charged(id)).toBe(180);
    });

    it("needs its currency while fees are on in another one", async () => {
      await w.fees({ amount: 25 });
      await w.settings({ invoice: { defaultCurrency: "INR" } });
      const usd = await w.sent(150, { currency: "USD" }), inr = await w.sent(9000, { currency: "INR" });
      expect(await patch({ amount: 2000 })).toMatchObject({ status: 400, message: expect.stringMatching(/in USD.*now INR/) });
      expect((await patch({ amount: 30, currency: "USD" })).status).toBe(200); // a new amount, still dollars
      expect((await patch({ graceDays: 4 })).status).toBe(200);
      expect((await w.provider.getSettings()).dunning.lateFee).toMatchObject({ amount: 30, currency: "USD" });
      expect((await patch({ amount: 2000, currency: "INR" })).status).toBe(200); // moved, for later fees only
      w.at(feeDue(5) + DAY); await w.run();
      expect([await total(usd), await total(inr)]).toEqual([150, 11_000]);
    });

    it("never stops fees from being turned off, or other settings from being saved", async () => {
      const id = await stale();
      const { lateFee } = (await w.provider.getSettings()).dunning;
      for (const change of [{ enabled: false }, { enabled: false, amount: 2000 }, { enabled: false, amount: 7, currency: "JPY" }, { maxTotal: 10 }, { maxTotal: null }])
        expect((await patch(change)).status, JSON.stringify(change)).toBe(200);
      expect((await w.patchSettings({ dunning: { reminderDays: [3] }, tax: { setAsidePercent: 0.2 } })).status).toBe(200);
      expect(lateFee.enabled).toBe(false);
      expect(await charged(id)).toBe(150);
    });

    it("can be read and written back unchanged while fees are off", async () => {
      await stale();
      const { dunning } = await w.provider.getSettings();
      expect((await w.patchSettings({ dunning: { ...dunning, reminderDays: [10] } })).status).toBe(200);
      expect((await w.provider.getSettings()).dunning).toEqual({ ...dunning, reminderDays: [10] });
      // While fees are on there is one more field, and the refusal says what to do about it.
      await patch({ enabled: true, amount: 20 });
      const on = (await w.provider.getSettings()).dunning;
      expect(await w.patchSettings({ dunning: on })).toMatchObject({ status: 400, message: expect.stringMatching(/appliesFrom is set by Tallyhand.*leave it out/i) });
    });
  });

  describe("a default currency changed while late fees are off", () => {
    it("needs the amounts again before fees can be turned on", async () => {
      await w.settings({ invoice: { defaultCurrency: "INR" } });
      await w.fees({ amount: 2000, maxTotal: 9000 });
      await w.settings({ dunning: { lateFee: { enabled: false } } });
      await w.settings({ invoice: { defaultCurrency: "USD" } });
      const id = await w.sent(150, { currency: "USD" });
      // Neither alone, nor with only one of the two amounts.
      for (const lateFee of [{ enabled: true }, { enabled: true, amount: 25 }, { enabled: true, maxTotal: 100 }]) {
        expect(await w.patchSettings({ dunning: { lateFee } })).toMatchObject({ status: 400, message: expect.stringMatching(/entered in INR.*now USD/) });
        await expect(w.settings({ dunning: { lateFee } })).rejects.toThrow();
      }
      w.at(feeDue(5) + DAY); await w.run();
      expect(await total(id)).toBe(150);
      expect((await w.patchSettings({ dunning: { lateFee: { enabled: true, amount: 25, maxTotal: 100 } } })).status).toBe(200);
      const next = await w.sent(150, { currency: "USD", dueDate: DUE + 30 * DAY });
      w.at(DUE + 40 * DAY); await w.run();
      expect([await total(id), await total(next)]).toEqual([150, 175]);
    });

    it("does not stand in the way when the currency is the same, or the fee is only a percentage", async () => {
      await w.fees({ amount: 25 });
      await w.settings({ dunning: { lateFee: { enabled: false } } });
      expect((await w.patchSettings({ dunning: { lateFee: { enabled: true } } })).status).toBe(200);
      await w.settings({ dunning: { lateFee: { enabled: false, type: "percent", amount: 5 } } });
      await w.settings({ invoice: { defaultCurrency: "EUR" } });
      expect((await w.patchSettings({ dunning: { lateFee: { enabled: true } } })).status).toBe(200);
    });
  });

  it("warns in a settings preview when the change would start or change late fees", async () => {
    const preview = (patch: object) => w.patchSettings(patch, "?dry_run=true");
    expect((await preview({ dunning: { lateFee: { type: "flat", amount: 25 } } })).warnings).toEqual([]);
    const { warnings } = await preview({ dunning: { lateFee: { enabled: true, type: "flat", amount: 25, graceDays: 5, recurring: "once" } } });
    expect(warnings).toEqual([expect.stringMatching(/^Saving this turns late fees on\. Overdue invoices in USD are charged \$25\.00, once, after 5 grace days, with no maximum\. Only fees that fall due after you save are charged\.$/)]);
    expect((await w.provider.getSettings()).dunning.lateFee.enabled).toBe(false);
    await w.fees();
    expect((await preview({ dunning: { lateFee: { enabled: true, amount: 25 } } })).warnings).toEqual([]);
    expect((await preview({ dunning: { lateFee: { amount: 40 } } })).warnings).toEqual([expect.stringMatching(/^Saving this changes your late fees\..*\$40\.00/)]);
    expect((await preview({ dunning: { lateFee: { enabled: false } } })).warnings).toEqual([]);
    expect((await preview({ tax: { setAsidePercent: 0.2 } })).warnings).toEqual([]);
  });

  describe("a percentage above 50", () => {
    it("is refused, however it gets there, and never stops fees from being turned off", async () => {
      await w.fees({ type: "percent", amount: 5 });
      for (const lateFee of [{ amount: 51 }, { type: "percent", amount: 2000 }, { enabled: true, amount: 500 }]) {
        expect(await w.patchSettings({ dunning: { lateFee } })).toMatchObject({ status: 400, message: expect.stringMatching(/more than 50%/) });
        await expect(w.settings({ dunning: { lateFee } } as never)).rejects.toThrow();
      }
      expect((await w.patchSettings({ dunning: { lateFee: { amount: 50 } } })).status).toBe(200);
      expect((await w.patchSettings({ dunning: { lateFee: { enabled: false, type: "percent", amount: 2000 } } })).status).toBe(200);
      expect((await w.patchSettings({ dunning: { lateFee: { enabled: true } } })).status).toBe(400);
    });

    it("already stored is not charged, and the run says so", async () => {
      await w.fees({ type: "percent", amount: 5 });
      const settings = await w.provider.getSettings();
      await w.storeSettings({ ...settings, dunning: { ...settings.dunning, lateFee: { ...settings.dunning.lateFee, amount: 2000 } } });
      const id = await w.sent(150);
      w.at(feeDue(5) + DAY);
      expect(reasons(await w.run(), id)).toContain("rate_too_high");
      expect(await total(id)).toBe(150);
    });
  });

  describe("a late-fee line the customer reworded", () => {
    it("is still not part of what a percentage is taken of", async () => {
      await w.fees({ type: "percent", amount: 10, recurring: "monthly" });
      const id = await w.sent(100);
      w.at(feeDue(5)); await w.run();
      const { lineItems } = await w.invoice(id);
      await w.provider.updateInvoice(id, { status: "draft" });
      // Sent back by an agent, so the line also gets a new id.
      await w.provider.updateInvoice(id, { lineItems: [lineItems[0], { ...lineItems[1], id: "new", description: "Late payment charge" }], subtotal: 110, total: 110 });
      await w.provider.markInvoiceSent(await w.invoice(id));
      w.at(feeDue(5) + 31 * DAY); await w.run();
      expect(await total(id)).toBe(120);
    });
  });

  describe("an invoice that names no currency", () => {
    it("gets no amount of money when its client would see another currency, and still gets a percentage", async () => {
      // The share page and online payment show such an invoice in USD.
      await w.settings({ invoice: { defaultCurrency: "EUR" } });
      await w.fees();
      const id = await w.sent(100);
      w.at(feeDue(5));
      const skip = (await w.run()).invoices[0].skipped.at(-1);
      expect(skip).toMatchObject({ reason: "other_currency", message: expect.stringContaining("names no currency") });
      expect(await total(id)).toBe(100);
      w.at(START); await w.settings({ dunning: { lateFee: { type: "percent", amount: 3 } } });
      w.at(feeDue(5)); await w.run();
      expect(await total(id)).toBe(103);
    });
  });

  describe("documents that do not ask for money", () => {
    it.each(["Credit note", "CREDIT MEMO", "Pro forma invoice", "Proforma invoice", "Pro-forma", "Estimate", "Quote", "Quotation",
      "Credit-note", "CreditNote", "Credit notes", "CREDIT MEMOS", "Estimates", "Quotes", "Receipt", "Refund"])("leaves a %s alone", async (invoiceType) => {
      await w.fees();
      const id = await w.sent(100, { invoiceType }), before = await w.invoice(id);
      w.at(feeDue(5) + DAY);
      expect(reasons(await w.run(), id)).toEqual(["not_an_invoice"]);
      expect(await w.invoice(id)).toEqual(before);
    });
    it.each(["Tax invoice", "Rechnung", "Tax invoice / receipt", "Invoice (30-day credit)"])("treats a %s as an invoice", async (invoiceType) => {
      await w.fees();
      const id = await w.sent(100, { invoiceType });
      w.at(feeDue(5) + DAY); await w.run();
      expect(await total(id)).toBe(125);
    });
  });

  describe("monthly fees around the turn of a period", () => {
    it("are at least 15 days apart, and none is lost when runs are regular", async () => {
      await w.fees({ recurring: "monthly" });
      const id = await w.sent(100);
      w.at(feeDue(5) + 30 * DAY - HOUR); await w.run(); // the last hour of the first period
      for (const [days, expected] of [[30, 125], [44, 125], [45, 150], [59, 150], [60, 175]]) {
        w.at(feeDue(5) + days * DAY); await w.run();
        expect(await total(id), `day ${days}`).toBe(expected);
      }
      w.at(START);
      const weekly = await w.sent(100);
      for (let d = 0; d < 180; d += 7) { w.at(feeDue(5) + d * DAY); await w.run({ invoiceIds: [weekly] }); }
      expect((await w.invoice(weekly)).lateFeeApplications).toHaveLength(6);
    });
  });

  it.runIf(kind === "convex")("cannot be told that it is later than it is", async () => {
    const convex = w.convex!;
    await w.fees();
    const id = await w.sent(100);
    w.at(DUE + DAY);
    // A signed-in browser can call this function itself, with any date.
    const args = { userId: "local", serverSecret: process.env.TALLY_CONVEX_SERVER_SECRET, id, now: DUE + 400 * DAY, firstRunAt: 0 };
    const preview = await convex.query(makeFunctionReference<"query">("tally:overduePreview"), args);
    expect(preview.plan.lateFee).toBeNull();
    await convex.mutation(makeFunctionReference<"mutation">("tally:overdueSettle"), args);
    expect(await w.invoice(id)).toMatchObject({ total: 100, overdueNotifiedAt: DUE + DAY });
  });

  describe("an invoice on which nothing is owed", () => {
    const line = (amount: number) => ({ id: "li", description: "Free work", quantity: 1, rate: amount, amount, sourceType: "manual" as const });
    /** Stored directly: the API refuses negative lines, but an imported or older record can have one. */
    const owing = async (amount: number) => {
      const id = await w.sent(100);
      if (amount !== 100) {
        const row = { ...(await w.invoice(id)), lineItems: [line(amount)], subtotal: amount, total: amount };
        if (w.convex) await w.convex.run(async (ctx) => {
          const doc = (await ctx.db.query("invoices").collect()).find((i) => i.id === id)!;
          await ctx.db.patch(doc._id, { lineItems: row.lineItems, subtotal: amount, total: amount });
        });
        else (w.provider as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db
          .prepare("UPDATE invoices SET data = ? WHERE id = ?").run(JSON.stringify(row), id);
      }
      return id;
    };

    it.each([0, -40, 0.004])("gets no flat fee, percentage or reminder at a total of %d", async (amount) => {
      for (const terms of [{ type: "flat", amount: 25 }, { type: "percent", amount: 10 }]) {
        w.at(START);
        await w.fees(terms);
        const id = await owing(amount), before = await w.invoice(id);
        w.at(feeDue(5) + DAY);
        const report = await w.run({ invoiceIds: [id] });
        expect(await w.invoice(id)).toEqual(before);
        expect([report.reminders, report.lateFees, reasons(report, id)]).toEqual([[], [], ["nothing_owed"]]);
      }
    });

    it.each([{ type: "flat", amount: 25 }, { type: "percent", amount: 10 }])("gets no new fee when all that is left is an earlier late fee ($type)", async (terms) => {
      await w.fees({ ...terms, recurring: "monthly" });
      const id = await w.sent(100);
      w.at(feeDue(5)); await w.run();
      // The customer waives the work but leaves the fee line.
      const charged = await w.invoice(id), fee = charged.lineItems[1];
      await w.provider.updateInvoice(id, { status: "draft" });
      await w.provider.updateInvoice(id, { lineItems: [fee], subtotal: fee.amount, total: fee.amount });
      await w.provider.markInvoiceSent(await w.invoice(id));
      w.at(feeDue(5) + 31 * DAY);
      expect(reasons(await w.run(), id)).toContain("nothing_owed");
      expect(await total(id)).toBe(fee.amount);
    });

    it("gets no fee when a checkout settled it in full", async () => {
      await w.fees();
      const id = await w.sent(100);
      await w.pay(await w.checkout(id));
      w.at(feeDue(5) + DAY);
      expect(reasons(await w.run({ invoiceIds: [id] }), id)).toEqual(["not_sent"]);
      expect(await w.invoice(id)).toMatchObject({ status: "paid", total: 100 });
    });
  });

  describe("a default currency changed after late fees were turned on", () => {
    it("never charges the same number in the new currency", async () => {
      await w.settings({ invoice: { defaultCurrency: "INR" } });
      await w.fees({ amount: 2000 });
      w.at(START + DAY);
      await w.settings({ invoice: { defaultCurrency: "USD" } }); // what the settings page sends
      const usd = await w.sent(150, { currency: "USD" }), inr = await w.sent(90_000, { currency: "INR" });
      w.at(feeDue(5) + DAY);
      const report = await w.run();
      expect(await total(usd)).toBe(150);
      expect(report.invoices.find((i) => i.invoiceId === usd)?.skipped.at(-1)).toMatchObject({ reason: "other_currency",
        message: "No late fee: your late-fee amounts are in INR and this invoice is in USD." });
      expect(report.notice).toMatch(/amounts are in INR, and your default currency is now USD/);
      // What the customer did ask for still happens.
      expect(await total(inr)).toBe(92_000);
      // Turning fees off and on again, with the amount for the new currency, is how to move.
      await w.settings({ dunning: { lateFee: { enabled: false } } });
      await w.settings({ dunning: { lateFee: { enabled: true, amount: 25 } } });
      const next = await w.sent(150, { currency: "USD", dueDate: DUE + 30 * DAY });
      w.at(DUE + 40 * DAY); const later = await w.run();
      expect([await total(next), await total(usd), later.notice]).toEqual([175, 150, undefined]);
    });

    it("keeps monthly fees and their cap in the currency they were set in", async () => {
      await w.settings({ invoice: { defaultCurrency: "JPY" } });
      await w.fees({ amount: 2500, recurring: "monthly", maxTotal: 10_000 });
      const id = await w.sent(100, { currency: "USD" });
      w.at(feeDue(5)); await w.run();
      await w.settings({ invoice: { defaultCurrency: "USD" } });
      for (const month of [1, 2, 3]) { w.at(feeDue(5) + month * 30 * DAY); await w.run(); }
      expect(await total(id)).toBe(100);
      // A new amount must say which currency it is in.
      await expect(w.settings({ dunning: { lateFee: { amount: 2600 } } })).rejects.toThrow();
      await w.settings({ dunning: { lateFee: { amount: 2600, currency: "JPY" } } });
      w.at(feeDue(5) + 120 * DAY); await w.run();
      expect(await total(id)).toBe(100);
    });

    it("still charges a plain percentage, and a cap added later is in the currency shown then", async () => {
      await w.settings({ invoice: { defaultCurrency: "INR" } });
      await w.fees({ type: "percent", amount: 10, recurring: "monthly" });
      await w.settings({ invoice: { defaultCurrency: "USD" } });
      const id = await w.sent(100, { currency: "USD" });
      w.at(feeDue(5)); await w.run();
      expect(await total(id)).toBe(110);
      await w.settings({ dunning: { lateFee: { maxTotal: 15 } } });
      w.at(feeDue(5) + 30 * DAY); await w.run();
      expect(await total(id)).toBe(115);
    });
  });

  describe("the first runs after this ships", () => {
    it("charges nothing under terms saved before fees worked, until the customer turns them on again", async () => {
      // As stored by earlier versions: fees on, and nothing saying since when.
      const old = { ...DEFAULT_SETTINGS, dunning: { ...DEFAULT_SETTINGS.dunning, lateFee: { ...DEFAULT_SETTINGS.dunning.lateFee, enabled: true, graceDays: 5 } } };
      if (w.convex) await w.convex.run(async (ctx) => {
        const row = await ctx.db.query("settings").first();
        if (row) await ctx.db.patch(row._id, { data: old }); else await ctx.db.insert("settings", { userId: "local", data: old });
      });
      else (w.provider as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db
        .prepare("INSERT OR REPLACE INTO settings (id, data) VALUES ('singleton', ?)").run(JSON.stringify(old));
      const id = await w.sent(1000);
      for (const days of [10, 11, 45, 80]) {
        w.at(DUE + days * DAY);
        const report = await w.run();
        expect(report).toMatchObject({ lateFeeStatus: "paused", lateFees: [] });
        expect(report.notice).toMatch(/tick "Apply late fees" in Settings, or send enabled: false, then enabled: true/);
        expect(reasons(report, id)).toContain("terms_not_confirmed");
      }
      // Editing one term, or anything else, is not turning fees on.
      await w.settings({ dunning: { lateFee: { amount: 2 }, escalatingTone: false } });
      expect((await w.run()).lateFeeStatus).toBe("paused");
      expect(await total(id)).toBe(1000);

      // Sending enabled: true again is no switch; turning them off and on is.
      await w.settings({ dunning: { lateFee: { enabled: true } } });
      expect((await w.run()).lateFeeStatus).toBe("paused");
      await w.settings({ dunning: { lateFee: { enabled: false } } });
      await w.settings({ dunning: { lateFee: { enabled: true } } });
      const first = await w.run();
      expect(first).toMatchObject({ lateFeeStatus: "on", lateFees: [] });
      expect(reasons(first, id)).toContain("before_terms");
      w.at(DUE + 100 * DAY); await w.run(); await w.run();
      expect(await total(id)).toBe(1020);
    });

    it("skips reminders that fell due before the first run, and records later ones", async () => {
      const id = await w.sent(100);
      w.at(DUE + 20 * DAY);
      const first = await w.run();
      expect(first.reminders).toEqual([]);
      expect(first.invoices[0].skipped.map((s) => [s.item, s.reason, s.reminderDay])).toEqual([["reminder", "before_first_run", 7], ["reminder", "before_first_run", 14]]);
      expect((await w.invoice(id)).reminderLog).toBeUndefined();
      w.at(DUE + 31 * DAY);
      expect((await w.run()).invoices[0].remindersRecorded).toEqual([30]);
      expect((await w.invoice(id)).reminderLog).toEqual([{ reminderDay: 30, sentAt: DUE + 31 * DAY }]);
      // A weekly job reaches a new invoice some days after its reminder fell due.
      const later = await w.sent(100, { dueDate: DUE + 40 * DAY });
      w.at(DUE + 50 * DAY);
      expect((await w.run({ invoiceIds: [later] })).invoices[0].remindersRecorded).toEqual([7]);
    });
  });

  describe("the report", () => {
    it("previews exactly what the run then does, and changes nothing", async () => {
      await w.fees();
      const id = await w.sent(100), paying = await w.sent(100);
      w.at(DUE + HOUR); await w.run();
      await w.checkout(paying);
      w.at(DUE + 8 * DAY);
      const before = [await w.invoice(id), await w.invoice(paying)];
      const preview = await w.preview();
      expect([await w.invoice(id), await w.invoice(paying)]).toEqual(before);
      const run = await w.run();
      expect({ ...run, dryRun: true }).toEqual(preview);
      expect(run.invoices).toEqual(expect.arrayContaining([
        { invoiceId: id, invoiceNumber: "SYN-1", remindersRecorded: [7], lateFee: 25, total: 125, skipped: [] },
        expect.objectContaining({ invoiceId: paying, remindersRecorded: [], lateFee: 0, total: 100 }),
      ]));
      // The reminder text asks for what is owed after the fee.
      expect(run.reminders).toEqual([expect.objectContaining({ amountDue: 125, body: expect.stringContaining("$125.00") })]);
      expect(await total(id)).toBe(125);
    });

    it("answers for every invoice asked for by id", async () => {
      const id = await w.sent(100, { dueDate: DUE + 90 * DAY });
      w.at(DUE);
      const report = await w.run({ invoiceIds: [id, "inv_missing"] });
      expect([reasons(report, id), reasons(report, "inv_missing")]).toEqual([["not_overdue"], ["not_found"]]);
    });

    it("never charges or records anything when a preview was asked for in any spelling", async () => {
      await w.fees();
      const id = await w.sent(100);
      w.at(feeDue(5) + DAY);
      const asked: Array<[object, string]> = [
        [{ dryRun: "true" }, ""], [{ dryRun: "false" }, ""], [{ dryRun: 1 }, ""], [{ dryRun: "yes" }, ""], [{ dryRun: null }, ""], [{ dryRun: [true] }, ""],
        [{}, "?dry_run=TRUE"], [{}, "?dry_run=1"], [{}, "?dry_run="], [{}, "?dry-run=yes"],
        [{}, "?dry_run=false&dry_run=true"], [{}, "?dry_run=true&dry-run=false"], [{ dryRun: "true" }, "?dry_run=true"],
      ];
      for (const [body, query] of asked) {
        const reply = await w.call({ ...body, invoiceIds: [id] }, query);
        const label = `${JSON.stringify(body)} ${query}`;
        expect(reply.status, label).toBe(400);
        expect(reply.error?.message, label).toMatch(/Nothing was done.*true or false/i);
      }
      // What a preview flag in the right place and type does.
      expect((await w.call({ dryRun: true, invoiceIds: [id] })).data).toMatchObject({ dryRun: true, lateFees: [{ amount: 25 }] });
      expect((await w.call({ dryRun: true, invoiceIds: [id] }, "?dry_run=true")).data.dryRun).toBe(true);
      const untouched = await w.invoice(id);
      expect([untouched.total, untouched.overdueNotifiedAt, untouched.reminderLog]).toEqual([100, undefined, undefined]);
      expect((await w.call({ dryRun: false, invoiceIds: [id] })).data.dryRun).toBe(false);
      expect(await total(id)).toBe(125);
    });

    it("does nothing at all when the body cannot be read as the object it was meant to be", async () => {
      await w.fees();
      const named = await w.sent(100), bystander = await w.sent(100);
      w.at(feeDue(5) + DAY);
      const ids = JSON.stringify([named]);
      const bodies: Array<[string, Record<string, string>?]> = [
        [`{"dryRun":true,"invoiceIds":${ids},}`], [`{'dryRun': True, 'invoiceIds': ${ids}}`], [`{dryRun:true}`],
        [`dryRun=true&invoiceIds=${named}`, { "content-type": "application/x-www-form-urlencoded" }],
        [JSON.stringify(JSON.stringify({ dryRun: true, invoiceIds: [named] }))], [`[{"dryRun":true,"invoiceIds":${ids}}]`],
        ["null"], ["true"], ["42"], [`"x"`], [`{"invoiceIds":${ids},"invoiceIds":[]}`], [`{"dryRun":true,"dryRun":false}`],
        [`{"invoiceIds":"${named}"}`], [`{"invoiceIds":{"0":"${named}"}}`], [`{"invoiceIds":[1]}`], [`{"invoiceIds":[null]}`],
      ];
      for (const [body, headers] of bodies) {
        const reply = await w.call(body, "", headers);
        expect([reply.status, reply.error?.message], body).toEqual([400, expect.stringMatching(/Nothing was done|invoiceIds must be/)]);
      }
      for (const id of [named, bystander]) {
        const invoice = await w.invoice(id);
        expect([invoice.total, invoice.overdueNotifiedAt, invoice.reminderLog]).toEqual([100, undefined, undefined]);
      }
      // An absent or empty body is the documented way to check every invoice.
      expect((await w.call("", "?dry_run=true")).data.invoices).toHaveLength(2);
      expect((await w.call("   ", "?dry_run=true")).data.invoices).toHaveLength(2);
    });

    it("refuses an empty list of invoices instead of running all of them", async () => {
      const id = await w.sent(100);
      w.at(DUE + 8 * DAY);
      expect(await w.call({ invoiceIds: [] })).toMatchObject({ status: 400, error: { message: expect.stringContaining("leave it out") } });
      expect((await w.invoice(id)).overdueNotifiedAt).toBeUndefined();
    });

    it("carries on past an invoice that fails, says so, and fails when nothing worked", async () => {
      await w.fees();
      const bad = await w.sent(100), good = await w.sent(100);
      w.at(feeDue(5));
      const settle = w.provider.settleOverdue!.bind(w.provider);
      w.provider.settleOverdue = async (id, input) => { if (id === bad) throw new Error("synthetic"); return settle(id, input); };
      const report = await w.run();
      expect([reasons(report, bad), await total(bad), await total(good)]).toEqual([["failed"], 100, 125]);
      await expect(w.run({ invoiceIds: [bad] })).rejects.toThrow("synthetic");
    });
  });

  it("is the only way to change reminder history or add a fee to a sent invoice", async () => {
    const id = await w.sent(100), invoice = await w.invoice(id);
    const line = { id: "x", description: "Late fee", quantity: 1, rate: 25, amount: 25, sourceType: "manual" as const };
    const patches: Partial<Invoice>[] = [
      { reminderLog: [{ reminderDay: 7, sentAt: 1 }] }, { overdueNotifiedAt: 1 },
      { lineItems: [...invoice.lineItems, line], subtotal: 125, total: 125, lateFeeApplications: [{ appliedAt: 1, amount: 25 }] },
    ];
    const { updateInvoiceWithinLock } = await import("@/core/billing-workflows");
    for (const patch of patches) {
      await expect(updateInvoiceWithinLock(w.provider, id, patch)).rejects.toThrow(/only by a reminder run/);
      // On Convex the database refuses as well: this is what stops an older app version's run.
      if (kind === "convex") await expect(w.provider.updateInvoice(id, patch)).rejects.toThrow();
    }
    expect(await w.invoice(id)).toEqual(invoice);
  });
});

describe("overdue runs across versions on convex", () => {
  let w: Workspace;
  beforeEach(async () => { w = await openWorkspace("convex"); });
  afterEach(() => w.close());

  it("lets the app version before this one collect on an invoice that has history and a fee", async () => {
    await w.fees();
    const id = await w.sent(100);
    w.at(DUE + HOUR); await w.run();
    w.at(DUE + 8 * DAY); await w.run();
    const row = await w.invoice(id);
    expect(row.lateFeeApplications).toHaveLength(1);
    // That version's mapping does not read the three fields, and its fingerprint covers everything it reads.
    const seenByOldApp = { ...row };
    for (const unseen of ["reminderLog", "lateFeeApplications", "overdueNotifiedAt"] as const) delete seenByOldApp[unseen];
    const { invoiceFingerprint } = await import("@/core/financial/snapshot");
    w.provider.getInvoice = async () => seenByOldApp;
    const attempt = await w.checkout(id);
    expect(attempt.invoice.fingerprint).toBe(invoiceFingerprint(seenByOldApp));
    await w.pay(attempt);
    expect((await w.convex!.run((ctx) => ctx.db.query("invoices").first()))?.status).toBe("paid");
  });

  it.each([
    ["a flat $25", { type: "flat", amount: 25 }],
    ["10 percent", { type: "percent", amount: 10 }],
    ["10 percent with a $40 cap", { type: "percent", amount: 10, maxTotal: 40 }],
  ] as const)("does not turn late fees back on after a restore when the settings are read and written back (%s)", async (_terms, terms) => {
    await w.fees(terms);
    await w.restore();
    const id = await w.sent(150);
    // A script or agent changes only the reminder days, by sending back the group it read.
    const { dunning } = await w.readSettings();
    const lateFee = { ...dunning.lateFee };
    delete lateFee.appliesFrom; // the API refuses it, so a careful client leaves it out
    expect((await w.patchSettings({ dunning: { ...dunning, lateFee, reminderDays: [10] } })).status).toBe(200);
    w.at(feeDue(5) + DAY);
    expect(await w.run()).toMatchObject({ lateFeeStatus: "off", lateFees: [] });
    expect((await w.invoice(id)).total).toBe(150);
  });

  it("keeps history through a backup and restore, and turns late fees off", async () => {
    await w.fees();
    const id = await w.sent(100);
    w.at(DUE + 8 * DAY); await w.run();
    const before = await w.invoice(id);
    const args = { userId: "local", serverSecret: process.env.TALLY_CONVEX_SERVER_SECRET };
    const { bundle, revision } = await w.convex!.query(makeFunctionReference<"query">("backup:read"), args);
    await w.convex!.mutation(makeFunctionReference<"mutation">("backup:replace"), { ...args, action: "import", confirmation: "REPLACE CLOUD DATA", expectedRevision: revision, bundle });
    expect(await w.invoice(id)).toMatchObject({ lateFeeApplications: before.lateFeeApplications, overdueNotifiedAt: before.overdueNotifiedAt, total: 125 });
    w.at(DUE + 50 * DAY);
    // Restoring turns late fees off: whoever restores turns them on again, seeing the terms.
    expect(await w.run()).toMatchObject({ lateFeeStatus: "off", lateFees: [], notice: expect.stringMatching(/turned off when this workspace was restored from a backup/) });
    expect((await w.readSettings()).restoredAt).toBe(DUE + 8 * DAY);
    // The amounts are still in the currency they were entered in, so it is kept.
    const { lateFee } = (await w.provider.getSettings()).dunning;
    expect([lateFee.enabled, lateFee.appliesFrom, lateFee.currency]).toEqual([false, undefined, "USD"]);
    // Turning them on again ends that reason.
    await w.settings({ dunning: { lateFee: { enabled: true } } });
    expect((await w.readSettings()).restoredAt).toBeUndefined();
    expect((await w.run()).notice).toBeUndefined();
  });
});
