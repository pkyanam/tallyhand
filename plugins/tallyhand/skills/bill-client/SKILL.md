---
name: bill-client
description: "Prepare, review and manage Tallyhand invoice drafts, recurring schedules, retainers, public invoice or timesheet links and overdue reminders."
---

# Bill a client safely

Read the client's project, settings, existing draft invoices and relevant unbilled work. Determine an explicit date window and timezone. Exclude source entries already present in an existing draft. Check terms, rate, currency, tax and payment instructions before calculating totals; do not assume Net 14.

Create a draft only after the requested work and totals are clear. Review source IDs, line amounts, due date and totals. A draft has no public link, and creating one does not send it or mark it paid. send_invoice creates the link and emails no one. Before sending, explain that anyone with the link can view the invoice/PDF, and set cloudLinkEnabled=false on the draft if sharing is not approved. Never infer payment from a draft, due date, reminder or a verbal plan to pay.

Preview recurring schedules before saving. A schedule requires an actual runner. Current unbilled schedules sweep all dates and reserve sources when generating drafts; explain this limitation instead of promising a previous-calendar-month policy.

Use preview_overdue_reminders before run_overdue_reminders. A run records reminders and adds late fees to sent invoices; it sends no messages. Show the reminders, each late fee and the skipped items with their reasons, then obtain explicit approval. If lateFeeStatus is paused or off, no fee is charged until the user reviews the late-fee terms and approves turning them on. To turn them on: get_settings, then update_settings with the revision it returned and dunning.lateFee.enabled true; if they were paused, send enabled false first, then true with the new revision. Ask the user for any amount in the default currency instead of resending numbers you read. Read the warnings in each reply: a save can be accepted and start nothing. Only fees that fall due after that are charged. To share, identify the target, public-link audience and expiry first; create_share_link requires confirmPublicSharing=true. Return the capability URL only to the user unless they explicitly ask to send it elsewhere.

Use get_invoice to read the complete saved invoice and its shareUrl/pdfUrl. Use update_invoice to edit draft lineItems, clientId, dates, notes, paymentMethod, currency or template; lineItems replaces the entire list, so preserve sourceType/sourceId for tracked work and markupPercent on expenses. Return the actual shareUrl and pdfUrl to the user. Do not invent URLs or generate a substitute PDF. Null links are normal for a draft. For the user to review a draft, show its contents from get_invoice; publish a draft with cloudLinkEnabled=true only if they ask. On a sent invoice, explain the sharingWarning. Disabling cloudLinkEnabled revokes existing links; setting it to true creates a new one. Sending never brings back a revoked link. Downloading a PDF never sends an invoice or changes its draft status. Use send_invoice only when issuing/marking sent is approved, then get_invoice for the current links.

A sent invoice is locked, and so are the time and amounts of the work on it. To correct one, get approval, call update_invoice with only status draft, edit it, and send it again. An invoice line does not follow its time entry or expense, so after changing an entry replace the line too and check the total. A public link keeps working while the invoice is revised, and shows the draft. A sent invoice can be revised and then deleted, which frees its work. A paid invoice is final: bill any correction as a manual line on a new invoice. Use mark_invoice_paid only for confirmed payment, because it cannot be undone.

For payment-account authorization use get_control_link. Tools record financial activity; they do not transfer money or sign contracts.

## Tool availability
The tallyhand MCP dependency supplies the account tools. For setup, get_settings and update_settings are separate required operations. If a required tool is not initially visible, use the host’s tool-discovery/search facility by its exact name. If it is still absent, report the missing tool and check the installed plugin’s scanned tool list; do not claim the account API lacks that operation or invent an alternate tool. A newly deployed schema may require the plugin connection to be refreshed/rescanned and a new conversation.

## Billing email and scheduling contract
business.email is one primary contact address. business.billingEmails is an array of up to 10 additional valid contact addresses displayed on invoices; it does not add outgoing-email recipients. Both invoice preview and PDF display the deduplicated addresses.
The open web app checks due schedules at startup and every 15 minutes, throttled to one automatic run per hour per browser. Creating a schedule does not create always-on server cron. An external authenticated runner is required for unattended execution while the app is closed. Schedule runs create drafts; they do not send invoices or record payment.

## Data boundaries
Never request or transmit credentials, government identifiers, payment-card data or health records. Use secure application controls for restricted fields.
