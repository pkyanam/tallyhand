"use client";

import * as React from "react";
import { useLiveQuery } from "@/lib/data/use-live-query";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { invoiceRepo, settingsRepo } from "@/lib/db/repos";
import { describeLateFee, firstOverdueRun, isOverdue, lateFeesOn, namesMoney, otherCurrencyNotice, planOverdue, type LateFeePolicy } from "@/core/dunning";
import { lateFeeProblem, restoredNotice, settingsRevision, workspaceCurrency } from "@/core/settings";
import type { SettingsPatch } from "@/core/storage";
import type { Settings } from "@/lib/db/types";
import { formatCurrency } from "@/lib/utils";

/* ------------------------------------------------------------------ */
/* dunning                                                             */
/* ------------------------------------------------------------------ */

/** Shown where the default currency is chosen: late-fee amounts do not follow it. */
export function LateFeeCurrencyHint({ settings }: { settings: Settings }) {
  const { lateFee } = settings.dunning;
  if (!lateFee.currency || !namesMoney(lateFee)) return null;
  return (
    <p className="text-xs text-muted-foreground">
      Your late-fee amounts stay in {lateFee.currency} if you change this. See
      Dunning &amp; late fees.
    </p>
  );
}

/** The late-fee fields as typed. Text, so that a field can be empty while it is being changed. */
interface LateFeeEdits {
  type?: LateFeePolicy["type"]; amount?: string; graceDays?: string; recurring?: LateFeePolicy["recurring"]; maxTotal?: string;
  /** The currency on screen when each amount was typed or confirmed. */
  amountIn?: string; maxTotalIn?: string;
}
type LateFeeChange = NonNullable<NonNullable<SettingsPatch["dunning"]>["lateFee"]>;

/**
 * Late-fee terms are one decision. Nothing is saved while typing, and the
 * sentence above the buttons says what the terms on screen would charge.
 *
 * Saving sends only what was edited. Turning fees on sends every term on screen.
 * Amounts of money go with the currency shown beside them, and only once the
 * customer has typed or confirmed them in it: a number stored in another
 * currency must not be sent back as if it had been chosen in this one.
 */
function LateFeeTerms({ settings }: { settings: Settings }) {
  const { dunning } = settings;
  const saved = dunning.lateFee;
  const [edits, setEdits] = React.useState<LateFeeEdits>({});
  const [failed, setFailed] = React.useState<string | null>(null);
  // On only once the terms were saved since fees began to work; see mergeSettings.
  const feesOn = lateFeesOn(saved);
  const feesPaused = saved.enabled && !feesOn;
  const currency = workspaceCurrency(settings);

  const shown = {
    type: saved.type, amount: String(saved.amount), graceDays: String(saved.graceDays), recurring: saved.recurring,
    maxTotal: saved.maxTotal === undefined ? "" : String(saved.maxTotal), ...edits,
  };
  const number = (text: string, whole = false) => {
    const n = text.trim() === "" ? NaN : Number(text);
    return Number.isFinite(n) && n >= 0 && (!whole || Number.isInteger(n)) ? n : undefined;
  };
  const amount = number(shown.amount), graceDays = number(shown.graceDays, true);
  const maxTotal = shown.maxTotal.trim() === "" ? null : number(shown.maxTotal);
  const terms = amount === undefined || graceDays === undefined || maxTotal === undefined ? null
    : { type: shown.type, amount, graceDays, recurring: shown.recurring, maxTotal };
  // Once on, amounts of money stay in the currency they were turned on in.
  const feeCurrency = feesOn && namesMoney(saved) ? saved.currency! : currency;
  const money = ([...(shown.type === "flat" ? ["amount"] : []), ...(shown.maxTotal.trim() !== "" ? ["maxTotal"] : [])]) as Array<"amount" | "maxTotal">;
  const settled = feesOn || (namesMoney(saved) && saved.currency === currency);
  const unconfirmed = !settled && money.some((key) => edits[`${key}In`] !== feeCurrency);
  const moneyEdited = money.some((key) => edits[`${key}In`] !== undefined);
  const currencyNotice = otherCurrencyNotice(saved, currency) ?? (unconfirmed && namesMoney(saved)
    ? `${saved.currency ? `The amounts below were entered in ${saved.currency}, and your default currency is now ${currency}.` : "Tallyhand did not record which currency the amounts below were entered in."} Enter them again in ${currency} before you turn late fees on, or confirm them if they are already right.`
    : undefined);

  // What "Save" sends: the edited fields. A type always goes with its amount.
  const changes: LateFeeChange = !terms ? {} : {
    ...(terms.type !== saved.type ? { type: terms.type, amount: terms.amount } : terms.amount !== saved.amount ? { amount: terms.amount } : {}),
    ...(terms.graceDays !== saved.graceDays ? { graceDays: terms.graceDays } : {}),
    ...(terms.recurring !== saved.recurring ? { recurring: terms.recurring } : {}),
    ...(terms.maxTotal !== (saved.maxTotal ?? null) ? { maxTotal: terms.maxTotal } : {}),
  };
  const amounts: LateFeeChange = !terms || money.length === 0 ? {}
    : { ...Object.fromEntries(money.map((key) => [key, terms[key]])), currency: feeCurrency };
  if (moneyEdited && !unconfirmed) Object.assign(changes, amounts);
  const dirty = !terms || Object.keys(changes).length > 0;

  const problem = !terms
    ? amount === undefined
      ? shown.type === "percent" ? "Enter the rate, in percent." : `Enter the amount, in ${feeCurrency}.`
      : "Enter whole grace days, and a maximum that is a number or blank."
    : moneyEdited && unconfirmed ? `Enter or confirm every amount in ${feeCurrency}.`
    : lateFeeProblem(settings, { dunning: { lateFee: changes } });
  // Terms that may be stored are not always terms that may be charged.
  const turnOn: LateFeeChange = { enabled: true, ...terms, ...amounts };
  const cannotTurnOn = feesOn ? undefined : problem
    ?? (unconfirmed ? `Late fees can be turned on once every amount is entered or confirmed in ${feeCurrency}.` : lateFeeProblem(settings, { dunning: { lateFee: turnOn } }));

  const edit = (change: LateFeeEdits) => { setFailed(null); setEdits((before) => ({ ...before, ...change })); };
  /**
   * Save a change based on the settings on screen (`based`), so that it is
   * refused if they changed elsewhere since. Turning fees off is based on
   * nothing: it must always work. Returns the saved settings, or null if refused.
   */
  const save = async (change: LateFeeChange, based: Settings | null = settings): Promise<Settings | null> => {
    setFailed(null);
    try {
      const next = await settingsRepo.update({ ...(based ? { revision: await settingsRevision(based) } : {}), dunning: { lateFee: change } });
      setEdits({});
      return next ?? based ?? settings;
    } catch {
      setFailed("This could not be saved, so nothing has changed. The settings may have been changed elsewhere: reload the page, check the terms and try again.");
      return null;
    }
  };
  const disabled = !dunning.enabled;

  return (
    <>
      <div className="flex items-center gap-2">
        <Checkbox
          id="latefee-enabled"
          checked={feesOn}
          aria-describedby="latefee-status latefee-charge"
          onCheckedChange={(c) => {
            if (c !== true) void save({ enabled: false }, null);
            // Paused terms are stored as on, and only a switch from off to on starts fees.
            // If switching them off fails, stop there: the reason is shown.
            else void (async () => {
              const based = feesPaused ? await save({ enabled: false }, null) : settings;
              if (based) await save(turnOn, based);
            })();
          }}
          disabled={disabled || cannotTurnOn !== undefined}
        />
        <Label htmlFor="latefee-enabled" className="font-medium">
          Apply late fees
        </Label>
      </div>
      <p
        id="latefee-status"
        className={feesPaused ? "text-sm" : "text-xs text-muted-foreground"}
      >
        {feesOn
          ? `On. Only fees that fall due after ${new Date(saved.appliesFrom!).toLocaleString()} are charged, the last time you turned fees on or changed these terms.`
          : feesPaused
            ? "Late fees are paused. Your terms were saved before fees worked here, so none has been or will be charged. Check the terms below, then tick this box to start. Only fees that fall due after that are charged."
            : "Off. Check the terms below, then tick this box to start. Only fees that fall due after that are charged."}
      </p>
      {restoredNotice(settings) && <p role="status" className="text-sm">{restoredNotice(settings)}</p>}
      {currencyNotice && <p role="status" className="text-sm">{currencyNotice}</p>}
      {unconfirmed && terms && (
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => edit({ amountIn: feeCurrency, maxTotalIn: feeCurrency })}>
          Use these amounts in {feeCurrency}
        </Button>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="grid gap-1.5">
          <Label>Type</Label>
          <Select
            value={shown.type}
            // A number typed for the other type means something else, so it is cleared.
            onValueChange={(v) => edit({ type: v as LateFeePolicy["type"], amount: v === saved.type ? String(saved.amount) : "", amountIn: undefined })}
            disabled={disabled}
          >
            <SelectTrigger aria-label="Late fee type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="percent">Percent of invoice, before late fees</SelectItem>
              <SelectItem value="flat">Flat amount</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="latefee-amount">
            {shown.type === "flat" ? `Amount (${feeCurrency})` : "Rate (%)"}
          </Label>
          <Input
            id="latefee-amount"
            type="number"
            inputMode="decimal"
            min={0}
            value={shown.amount}
            onChange={(e) => edit({ amount: e.target.value, amountIn: feeCurrency })}
            disabled={disabled}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="latefee-grace">Grace period (days)</Label>
          <Input
            id="latefee-grace"
            type="number"
            inputMode="numeric"
            min={0}
            value={shown.graceDays}
            onChange={(e) => edit({ graceDays: e.target.value })}
            disabled={disabled}
          />
        </div>
        <div className="grid gap-1.5">
          <Label>Re-apply</Label>
          <Select
            value={shown.recurring}
            onValueChange={(v) => edit({ recurring: v as LateFeePolicy["recurring"] })}
            disabled={disabled}
          >
            <SelectTrigger aria-label="Late fee frequency">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="once">Once</SelectItem>
              <SelectItem value="monthly">Every 30 days</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="grid gap-1.5 max-w-xs">
        <Label htmlFor="latefee-cap">Maximum total fees per invoice ({feeCurrency}), blank for none</Label>
        <Input
          id="latefee-cap"
          type="number"
          inputMode="decimal"
          min={0}
          value={shown.maxTotal}
          onChange={(e) => edit({ maxTotal: e.target.value, maxTotalIn: feeCurrency })}
          placeholder="No cap"
          disabled={disabled}
        />
      </div>
      <p id="latefee-charge" role="status" className="text-sm">
        {problem ?? cannotTurnOn ?? `${feesOn && !dirty ? "" : feesOn ? "If you save: " : "If you turn late fees on: "}${describeLateFee({ ...saved, ...terms!, maxTotal: terms!.maxTotal ?? undefined }, feeCurrency)}`}
      </p>
      {failed && <p role="alert" className="text-sm text-destructive">{failed}</p>}
      {dirty && (
        <div className="flex gap-2">
          <Button type="button" size="sm" disabled={disabled || problem !== undefined} onClick={() => void save(changes)}>
            Save late-fee terms
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => { setFailed(null); setEdits({}); }}>
            Cancel
          </Button>
        </div>
      )}
    </>
  );
}

export function DunningCard({ settings }: { settings: Settings }) {
  const dunning = settings.dunning;
  const invoices = useLiveQuery(() => invoiceRepo.list(), []);

  const [dunningFailed, setDunningFailed] = React.useState<string | null>(null);
  // Turning reminders back on resumes late fees too, so that save says which settings it is based on.
  const updateDunning = async (patch: Partial<Settings["dunning"]>) => {
    setDunningFailed(null);
    try { await settingsRepo.update({ ...(patch.enabled === true ? { revision: await settingsRevision(settings) } : {}), dunning: patch }); }
    catch { setDunningFailed("This could not be saved, so nothing has changed. Reload the page and try again."); }
  };
  const currency = workspaceCurrency(settings);

  const preview = React.useMemo(() => {
    if (!invoices || !dunning.enabled) return [];
    const now = Date.now();
    const firstRunAt = firstOverdueRun(invoices) ?? now;
    return invoices
      .filter((invoice) => isOverdue(invoice, now))
      // Payments are not visible here; a run checks them and skips those invoices.
      .map((invoice) => ({ invoice, plan: planOverdue(invoice, dunning, { now, firstRunAt, payment: "none", currency }) }));
  }, [invoices, dunning, currency]);

  const commitReminderDays = (raw: string) => {
    const days = raw
      .split(",")
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n >= 0);
    const unique = Array.from(new Set(days)).sort((a, b) => a - b);
    if (unique.length > 0) void updateDunning({ reminderDays: unique });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Dunning &amp; late fees</CardTitle>
        <CardDescription>
          Keeps a record of reminders on overdue invoices and adds late fees.
          Tallyhand emails no one. It happens when you or your agent start a
          run, or when your own scheduler calls{" "}
          <code className="text-xs">POST /api/v1/dunning/run</code>.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex items-center gap-2">
          <Checkbox
            id="dunning-enabled"
            checked={dunning.enabled}
            onCheckedChange={(c) => void updateDunning({ enabled: c === true })}
          />
          <Label htmlFor="dunning-enabled" className="font-normal">
            Enable dunning
          </Label>
        </div>
        {dunningFailed && <p role="alert" className="text-sm text-destructive">{dunningFailed}</p>}

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label>Reminder schedule (days overdue)</Label>
            <Input
              defaultValue={dunning.reminderDays.join(", ")}
              key={`days-${dunning.reminderDays.join(",")}`}
              onBlur={(e) => commitReminderDays(e.target.value)}
              placeholder="7, 14, 30"
              disabled={!dunning.enabled}
            />
            <p className="text-xs text-muted-foreground">
              Comma-separated. One reminder per day listed, per invoice. Days
              that passed before your first run are skipped.
            </p>
          </div>
          <div className="flex items-end gap-2 pb-1">
            <Checkbox
              id="dunning-tone"
              checked={dunning.escalatingTone}
              onCheckedChange={(c) =>
                void updateDunning({ escalatingTone: c === true })
              }
              disabled={!dunning.enabled}
            />
            <Label htmlFor="dunning-tone" className="font-normal">
              Escalating tone (friendly → firm → final notice)
            </Label>
          </div>
        </div>

        <div className="space-y-4 rounded-md border p-4">
          <LateFeeTerms settings={settings} />
          <p className="text-xs text-muted-foreground">
            A fee falls due once the due date and all grace days are over. It is
            added to the sent invoice as a line. Each run charges at most the
            current period&apos;s fee, and repeating a run adds nothing. A month with
            no run is not charged later. Invoices with a payment, an open
            checkout or nothing owed are left alone, and so are credit notes, pro
            formas, estimates and quotes. A percentage is taken of the total
            including tax.
          </p>
        </div>

        {preview.length > 0 ? (
          <div className="space-y-2">
            <Label>Overdue now</Label>
            <ul className="space-y-2">
              {preview.map(({ invoice, plan }) => (
                <li
                  key={invoice.id}
                  className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-sm"
                >
                  <span className="font-mono">{invoice.invoiceNumber}</span>
                  <span className="text-muted-foreground">
                    {formatCurrency(invoice.total, invoice.currency ?? currency)}
                  </span>
                  {plan.reminderDays.length > 0 && (
                    <Badge variant="secondary">
                      {plan.reminderDays.length} reminder
                      {plan.reminderDays.length === 1 ? "" : "s"} to record
                    </Badge>
                  )}
                  {plan.lateFee && (
                    <Badge variant="secondary">
                      {formatCurrency(plan.lateFee.amount, invoice.currency ?? currency)} fee due
                    </Badge>
                  )}
                  {(invoice.reminderLog?.length ?? 0) > 0 && (
                    <span className="text-xs text-muted-foreground">
                      {invoice.reminderLog?.length} recorded before
                    </span>
                  )}
                  {plan.skipped.map((skip) => (
                    <span key={`${skip.reason}-${skip.reminderDay ?? ""}`} className="w-full text-xs text-muted-foreground">
                      {skip.message}
                    </span>
                  ))}
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">
              This is a preview. Nothing is recorded or charged until a run, and
              a run skips invoices with a payment or an open checkout.
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {dunning.enabled
              ? "No overdue invoices right now."
              : "Dunning is disabled."}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* stripe payments (first-party plugin settings)                       */
/* ------------------------------------------------------------------ */

const STRIPE_PLUGIN_KEY = "stripe-payments";

export function StripeCard({ settings }: { settings: Settings }) {
  const values = settings.pluginSettings?.[STRIPE_PLUGIN_KEY] ?? {};
  const enabled = values.enabled !== false;
  const descriptor = typeof values.statementDescriptor === "string" ? values.statementDescriptor : "";

  const update = (patch: Record<string, string | number | boolean>) =>
    settingsRepo.update({
      pluginSettings: {
        ...settings.pluginSettings,
        [STRIPE_PLUGIN_KEY]: { ...values, ...patch },
      },
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Stripe payments</CardTitle>
        <CardDescription>
          Online invoice payments through your connected Stripe account.
          Connection credentials are encrypted on the server.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center gap-2">
          <Checkbox
            id="stripe-enabled"
            checked={enabled}
            onCheckedChange={(c) => void update({ enabled: c === true })}
          />
          <Label htmlFor="stripe-enabled" className="font-normal">
            Accept online payments
          </Label>
        </div>
        <div className="grid gap-1.5 max-w-xs">
          <Label>Statement descriptor (max 22 chars)</Label>
          <Input
            defaultValue={descriptor}
            key={`stripe-desc-${descriptor}`}
            maxLength={22}
            placeholder="e.g. TALLYHAND*SERVICES"
            onBlur={(e) => void update({ statementDescriptor: e.target.value.trim() })}
          />
          <p className="text-xs text-muted-foreground">
            Text on the payer&apos;s card statement.
          </p>
        </div>
        <div className="rounded-md border p-3 text-xs text-muted-foreground space-y-1">
          <p>
            Connect your Stripe account below. Server operators configure
            Stripe credentials and point signed webhooks at{" "}
            <code>/api/v1/stripe/webhook</code>.
          </p>
          <p>
            Self-hosted instances can also use a server Stripe key. Online
            collection currently supports USD and EUR.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

type ConnectStatus = { connected: boolean; supported?: boolean; message?: string; accountId?: string; livemode?: boolean; chargesEnabled?: boolean | null; payoutsEnabled?: boolean | null };
export function StripeConnectCard() {
  const [status, setStatus] = React.useState<ConnectStatus | null>(null);
  const [banner, setBanner] = React.useState<{kind:"success"|"error";text:string}|null>(null);
  const [busy, setBusy] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const refresh = React.useCallback(async () => {
    setLoadError(null);
    try {
      const r = await fetch("/api/v1/stripe/connect/status");
      if (!r.ok) throw new Error(r.status === 401 ? "Sign in to manage Stripe Connect." : "Couldn’t load Stripe connection status. Try again.");
      const j = await r.json();
      if (typeof j.data?.connected !== "boolean") throw new Error("Couldn’t load Stripe connection status. Try again.");
      setStatus(j.data);
    } catch (error) { setLoadError(error instanceof Error ? error.message : "Couldn’t load Stripe connection status. Try again."); }
  }, []);
  React.useEffect(() => { void refresh(); const u=new URL(window.location.href), result=u.searchParams.get("stripe"); if(result) { setBanner(result==="connected"?{kind:"success",text:"Stripe account connected."}:{kind:"error",text:result==="cancelled"?"Stripe connection was cancelled.":"Stripe connection failed."}); u.searchParams.delete("stripe"); u.searchParams.delete("reason"); window.history.replaceState({},"",u.toString()); } }, [refresh]);
  const disconnect=async()=>{setBusy(true);try{const r=await fetch("/api/v1/stripe/connect",{method:"DELETE",headers:{"x-tallyhand-sync":"1"}});if(!r.ok)throw new Error("Couldn’t disconnect Stripe. Your connection has not been confirmed removed.");await refresh();}catch{setBanner({kind:"error",text:"Couldn’t disconnect Stripe. Check its status before trying again."});}finally{setBusy(false);}};
  return <Card><CardHeader><CardTitle>Stripe Connect</CardTitle><CardDescription>Connect your Stripe account to receive invoice payments directly.</CardDescription></CardHeader><CardContent className="space-y-4">
    {banner&&<p role="status" className={banner.kind==="success"?"text-sm text-green-700":"text-sm text-destructive"}>{banner.text}</p>}
    {loadError ? <div role="alert" className="space-y-2"><p className="text-sm text-destructive">{loadError}</p><button className="text-sm underline" onClick={()=>void refresh()}>Retry Stripe status</button></div> : status?.supported === false ? <p className="text-sm text-muted-foreground">{status.message ?? "Stripe Connect is unavailable for this storage backend."}</p> : status?.connected ? <><div className="flex flex-wrap items-center gap-2"><Badge variant={status.livemode?"default":"secondary"}>{status.livemode?"LIVE":"TEST"}</Badge><Badge variant="outline">Charges {status.chargesEnabled?"enabled":"not enabled"}</Badge><Badge variant="outline">Payouts {status.payoutsEnabled?"enabled":"not enabled"}</Badge></div><p className="font-mono text-sm">{status.accountId}</p><div className="flex flex-wrap gap-3"><a className="text-sm underline" href="https://dashboard.stripe.com/settings/payouts" target="_blank" rel="noreferrer">Manage payouts &amp; bank details</a><button className="text-sm text-destructive underline" disabled={busy} onClick={()=>void disconnect()}>Disconnect</button></div></> : status ? <button className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground" onClick={()=>{window.location.href="/api/v1/stripe/connect/start"}}>Connect with Stripe</button> : <p className="text-sm text-muted-foreground">Loading Stripe status…</p>}
  </CardContent></Card>;
}

/* ------------------------------------------------------------------ */
/* tax                                                                 */
/* ------------------------------------------------------------------ */

export function TaxCard({ settings }: { settings: Settings }) {
  const percent = Math.round(settings.tax.setAsidePercent * 100);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Tax</CardTitle>
        <CardDescription>
          Sole-proprietor estimates on the Tax page use this reserve rate.
        </CardDescription>
      </CardHeader>
      <CardContent className="max-w-xs space-y-2">
        <Label>Set-aside rate (% of profit)</Label>
        <Input
          type="number"
          inputMode="decimal"
          min={0}
          max={100}
          defaultValue={String(percent)}
          key={`setaside-${percent}`}
          onBlur={(e) => {
            const n = Number.parseFloat(e.target.value);
            if (Number.isFinite(n) && n >= 0 && n <= 100) {
              void settingsRepo.update({ tax: { setAsidePercent: n / 100 } });
            }
          }}
        />
        <p className="text-xs text-muted-foreground">
          Suggested reserve for income + self-employment tax, e.g. 30.
        </p>
      </CardContent>
    </Card>
  );
}
