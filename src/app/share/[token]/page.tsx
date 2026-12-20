/**
 * /share/[token] — public client portal (no login required).
 * The signed token is the capability. Renders invoice / timesheet /
 * estimate views; the timesheet view includes the "Approve hours" action
 * and the invoice view includes the Pay button (payment plugin slot stub).
 */
import { headers } from "next/headers";
import { getShareDeps } from "@/lib/share/server-deps";
import { publicShareError, toPublicShare, type PublicShare } from "@/lib/share/public-view";
import { clientAddress, hitRateLimit } from "@/lib/share/rate-limit";
import { resolveShareToken } from "@/lib/share/service";
import { hasSharePaymentHandler } from "@/lib/share/payment-slot";
import { EstimateShareView, InvoiceShareView, TimesheetShareView } from "./share-views";

export const dynamic = "force-dynamic";

function ShareError({ title, detail }: { title: string; detail: string }) {
  return (
    <main className="min-h-screen flex items-center justify-center p-6">
      <div className="max-w-md text-center space-y-2">
        <h1 className="text-xl font-semibold">{title}</h1>
        <p className="text-sm text-muted-foreground">{detail}</p>
      </div>
    </main>
  );
}

export default async function SharePage(props: { params: Promise<{ token: string }> }) {
  const params = await props.params;
  const { token } = params;
  if (hitRateLimit("shareView", clientAddress(await headers()))) {
    return <ShareError title="Too many requests" detail="Wait a minute, then reload this page." />;
  }
  // The views below are client components: every prop they receive is written
  // into the page source, so they only ever get the visitor-safe shape.
  let share: PublicShare;
  try {
    share = toPublicShare(await resolveShareToken(getShareDeps(), token));
  } catch (err) {
    const { status, message } = publicShareError(err, "Could not load this shared page.");
    return (
      <ShareError
        title={status === 410 ? "This link has expired" : "Link unavailable"}
        detail={message}
      />
    );
  }

  return (
    <main className="min-h-screen bg-background">
      <header className="border-b">
        <div className="mx-auto max-w-3xl px-6 py-4 flex items-center justify-between">
          <span className="font-semibold">Tallyhand</span>
          <span className="text-xs text-muted-foreground">Shared securely</span>
        </div>
      </header>
      <div className="mx-auto max-w-3xl px-6 py-8">
        {share.type === "invoice" && (
          <InvoiceShareView
            token={token}
            invoice={share.invoice}
            paymentsConfigured={hasSharePaymentHandler()}
          />
        )}
        {share.type === "timesheet" && (
          <TimesheetShareView token={token} timesheet={share.timesheet} />
        )}
        {share.type === "estimate" && <EstimateShareView estimate={share.estimate} />}
      </div>
    </main>
  );
}
