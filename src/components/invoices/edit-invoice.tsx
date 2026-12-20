"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLiveQuery } from "@/lib/data/use-live-query";
import {
  ArrowLeft,
  CheckCheck,
  PencilLine,
  Save,
  Send,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { PageHeader } from "@/components/app/page-header";
import { useAppChrome } from "@/components/app/app-chrome-provider";
import { InvoiceEditor } from "./invoice-editor";
import { PdfDownloadButton } from "./pdf-download-button";
import {
  clientRepo,
  invoiceRepo,
  settingsRepo,
} from "@/lib/db/repos";
import {
  markInvoicePaid,
  markInvoiceSent,
  reviseInvoice,
  saveInvoice,
} from "@/lib/invoice-helpers";
import type { Invoice, InvoiceStatus } from "@/lib/db/types";
import { newInvoicePublicToken } from "@/lib/db/id";
import { InvoiceSharePanel } from "@/components/invoices/invoice-share-panel";

function statusBadge(status: InvoiceStatus) {
  switch (status) {
    case "paid":
      return (
        <Badge variant="outline" className="badge-positive">
          Paid
        </Badge>
      );
    case "sent":
      return (
        <Badge
          variant="outline"
          className="bg-primary/15 text-foreground border-primary/30"
        >
          Sent
        </Badge>
      );
    default:
      return (
        <Badge variant="outline" className="badge-quiet">
          Draft
        </Badge>
      );
  }
}

function localizationOf(i: Invoice) {
  return {
    currency: i.currency,
    taxRegion: i.taxRegion,
    sellerTaxId: i.sellerTaxId,
    sellerTaxIdLabel: i.sellerTaxIdLabel,
    buyerTaxId: i.buyerTaxId,
    sellerEmailVisible: i.sellerEmailVisible,
    buyerEmailVisible: i.buyerEmailVisible,
    serviceStart: i.serviceStart,
    serviceEnd: i.serviceEnd,
    invoiceType: i.invoiceType,
    paymentMethod: i.paymentMethod,
    paymentUrl: i.paymentUrl,
    bankAccount: i.bankAccount,
    swiftBic: i.swiftBic,
    qrEnabled: i.qrEnabled,
    qrPayload: i.qrPayload,
    qrDescription: i.qrDescription,
    amountInWords: i.amountInWords,
    template: i.template,
  };
}

function invoicesEqual(a: Invoice, b: Invoice): boolean {
  return (
    a.clientId === b.clientId &&
    a.invoiceNumber === b.invoiceNumber &&
    a.issueDate === b.issueDate &&
    a.dueDate === b.dueDate &&
    a.status === b.status &&
    a.subtotal === b.subtotal &&
    a.total === b.total &&
    (a.notes ?? "") === (b.notes ?? "") &&
    (a.publicToken ?? "") === (b.publicToken ?? "") &&
    JSON.stringify(a.lineItems) === JSON.stringify(b.lineItems) &&
    JSON.stringify(localizationOf(a)) === JSON.stringify(localizationOf(b))
  );
}

export function EditInvoiceContent({
  invoiceId,
  cloudSharingEnabled,
}: {
  invoiceId: string;
  cloudSharingEnabled: boolean;
}) {
  const router = useRouter();
  const { showNotice } = useAppChrome();

  const invoice = useLiveQuery(
    () => invoiceRepo.get(invoiceId),
    [invoiceId],
  );
  const clients = useLiveQuery(() => clientRepo.list(true), []);
  const settings = useLiveQuery(() => settingsRepo.read(), []);

  React.useEffect(() => {
    void settingsRepo.get();
  }, []);

  const [draft, setDraft] = React.useState<Invoice | null>(null);
  const lastSyncedRef = React.useRef<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  // Sync draft from DB when invoice changes and local draft matches what was
  // last saved (no unsaved user edits sitting on top).
  React.useEffect(() => {
    if (!invoice) return;
    if (!draft || draft.id !== invoice.id) {
      setDraft(invoice);
      lastSyncedRef.current = JSON.stringify(invoice);
      return;
    }
    if (lastSyncedRef.current === JSON.stringify(draft)) {
      setDraft(invoice);
      lastSyncedRef.current = JSON.stringify(invoice);
    }
  }, [invoice, draft]);

  const dirty = React.useMemo(() => {
    if (!draft || !invoice) return false;
    return !invoicesEqual(draft, invoice);
  }, [draft, invoice]);

  const handleSave = async () => {
    if (!draft) return;
    if (!draft.clientId) {
      showNotice("Pick a client before saving.");
      return;
    }
    setSaving(true);
    try {
      const publicToken = draft.publicToken ?? newInvoicePublicToken();
      await saveInvoice(draft.id, {
        clientId: draft.clientId,
        invoiceNumber: draft.invoiceNumber,
        issueDate: draft.issueDate,
        dueDate: draft.dueDate,
        lineItems: draft.lineItems,
        subtotal: draft.subtotal,
        total: draft.total,
        notes: draft.notes,
        publicToken,
        ...localizationOf(draft),
      });
      const nextDraft = { ...draft, publicToken };
      setDraft(nextDraft);
      lastSyncedRef.current = JSON.stringify({
        ...nextDraft,
        updatedAt: nextDraft.updatedAt,
      });
      showNotice("Saved.");
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "Could not save this invoice.");
    } finally {
      setSaving(false);
    }
  };

  /** Run an invoice action; a refusal (409) is shown instead of thrown. */
  const runAction = async (action: () => Promise<void>, done: string) => {
    try {
      await action();
      showNotice(done);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "Could not update this invoice.");
    }
  };

  const handleRevise = async () => {
    if (!invoice || invoice.status !== "sent") return;
    await runAction(() => reviseInvoice(invoice.id), `${invoice.invoiceNumber} is a draft again. Edit it, then mark it as sent.`);
  };

  const handleMarkSent = async () => {
    if (!invoice) return;
    if (invoice.status !== "draft") return;
    if (dirty) {
      showNotice("Save your changes before marking sent.");
      return;
    }
    await runAction(() => markInvoiceSent(invoice), `${invoice.invoiceNumber} marked as sent.`);
  };

  const handleMarkPaid = async () => {
    if (!invoice) return;
    if (invoice.status !== "sent") return;
    await runAction(() => markInvoicePaid(invoice.id), `${invoice.invoiceNumber} marked as paid.`);
  };

  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  const handleDelete = async () => {
    if (!invoice) return;
    const ok = window.confirm(
      `Delete ${invoice.invoiceNumber}? ${
        invoice.status !== "draft"
          ? "This invoice has been sent. Linked tasks/expenses keep their billed state."
          : "This cannot be undone."
      }`,
    );
    if (!ok) return;
    setDeleteError(null);
    try {
      await invoiceRepo.remove(invoice.id);
    } catch (error) {
      setDeleteError(
        error instanceof Error ? error.message : "Could not delete this invoice.",
      );
      return;
    }
    router.replace("/invoices");
  };

  if (invoice === undefined || !clients || !settings) {
    return (
      <>
        <PageHeader title="Invoice" />
        <Card>
          <CardContent className="p-10 text-sm text-muted-foreground">
            Loading…
          </CardContent>
        </Card>
      </>
    );
  }

  if (invoice === null || !draft) {
    return (
      <>
        <PageHeader
          title="Invoice not found"
          actions={
            <Button asChild variant="outline">
              <Link href="/invoices">
                <ArrowLeft className="mr-1 h-4 w-4" />
                Back
              </Link>
            </Button>
          }
        />
        <Card>
          <CardContent className="p-10 text-center text-sm text-muted-foreground">
            This invoice may have been deleted.
          </CardContent>
        </Card>
      </>
    );
  }

  const client = clients.find((c) => c.id === invoice.clientId);
  const readOnly = invoice.status !== "draft";

  return (
    <>
      <PageHeader
        title={
          <span className="inline-flex items-center gap-2">
            <span>{invoice.invoiceNumber}</span>
            {statusBadge(invoice.status)}
          </span>
        }
        description={client ? `For ${client.name}` : undefined}
        actions={
          <>
            <Button asChild variant="ghost">
              <Link href="/invoices">
                <ArrowLeft className="mr-1 h-4 w-4" />
                All invoices
              </Link>
            </Button>
            <PdfDownloadButton
              invoice={draft}
              settings={settings}
              client={client}
              disabled={dirty}
              cloud={cloudSharingEnabled}
            />
            {invoice.status === "draft" ? (
              <Button
                type="button"
                variant="outline"
                onClick={handleMarkSent}
                disabled={dirty}
              >
                <Send className="mr-1 h-4 w-4" />
                Mark as sent
              </Button>
            ) : null}
            {invoice.status === "sent" ? (
              <>
                <Button type="button" variant="outline" onClick={handleRevise}>
                  <PencilLine className="mr-1 h-4 w-4" />
                  Revise
                </Button>
                <Button type="button" variant="outline" onClick={handleMarkPaid}>
                  <CheckCheck className="mr-1 h-4 w-4" />
                  Mark as paid
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              variant="outline"
              onClick={handleDelete}
            >
              <Trash2 className="mr-1 h-4 w-4" />
              Delete
            </Button>
            {deleteError && (
              <div className="w-full rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {deleteError}
              </div>
            )}
            <Button
              type="button"
              onClick={handleSave}
              disabled={!dirty || saving || readOnly}
            >
              <Save className="mr-1 h-4 w-4" />
              {saving ? "Saving…" : dirty ? "Save changes" : "Saved"}
            </Button>
          </>
        }
      />

      {readOnly ? (
        <Card className="mb-4 border-border bg-secondary">
          <CardContent className="p-4 text-sm">
            {invoice.status === "paid"
              ? "This invoice is paid and locked. Create a new invoice for any correction."
              : "This invoice has been sent and is locked. Choose Revise to set it back to draft, make your changes, then mark it as sent again."}
          </CardContent>
        </Card>
      ) : null}

      <InvoiceSharePanel
        invoice={draft}
        savedInvoice={invoice}
        client={clients.find((c) => c.id === draft.clientId) ?? null}
        settings={settings}
        readOnly={invoice.status === "paid"}
        dirty={dirty}
        cloudSharingEnabled={cloudSharingEnabled}
      />

      <InvoiceEditor
        invoice={draft}
        onChange={setDraft}
        settings={settings}
        clients={clients}
        readOnly={readOnly}
      />
    </>
  );
}
