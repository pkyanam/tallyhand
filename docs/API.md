# Tallyhand API v1 — Agent Quickstart

The REST API lets AI agents (and scripts, and the `tally` CLI) drive Tallyhand
without a browser. It uses the configured server storage provider: SQLite,
Postgres/Neon, or Convex. The hosted deployment uses Convex with per-user
isolation. Browser-only IndexedDB data is not accessible through hosted APIs.

Canonical machine-readable spec: `GET /openapi.json`. The existing
`GET /api/v1/openapi.json` URL serves the same API-owned document.
`GET /openapi.yaml` provides the identical contract in YAML. Discovery metadata
links both formats; no endpoints or schemas are omitted from either.

## Enabling

```bash
export TALLYHAND_API_TOKEN="a-long-random-secret"   # required — API returns 503 without it
export TALLYHAND_DB_PATH="$HOME/.tallyhand/tallyhand.db"  # optional — this is the default
export TALLY_STORAGE="sqlite"                      # local server storage
export TALLY_AUTH="none"                           # single-user local mode
```

Then start the Next.js server (`npm run dev` / `npm start`). The API lives at
`<origin>/api/v1`.

## Auth

Hosted users create a personal API key at
https://tallyhand.xyz/settings/connect. Workspace routes accept:

```
Authorization: Bearer <personal-api-key-or-resource-bound-OAuth-access-token>
```

`/api/v1/health` and both OpenAPI URLs are public. OAuth uses Clerk, S256
PKCE, user consent and resource `https://tallyhand.xyz/api/mcp`, including
when the token is used for REST workspace operations. Scopes are `tally:read`,
`tally:write` and `tally:manage`; request only those needed. Discover the
authorization server through `/.well-known/oauth-protected-resource/api/mcp`.
Browser-session JWTs are not OAuth access tokens. API-key and OAuth-client
management require browser sign-in, not an API key or OAuth bearer token.
See the [integration guide](https://tallyhand.xyz/docs/integrations).

Self-hosted single-user deployments can configure `TALLYHAND_API_TOKEN`
instead. Missing/invalid credentials return 401; a disabled single-user
API returns 503. Provider-specific operations may be unavailable; query
`GET /api/v1/capabilities` before using them.

## Remote MCP

The same deployment also serves the MCP server over **Streamable HTTP**
(stateless) at `<origin>/api/mcp` — one deployment for web, REST, and MCP.
It exposes the exact same tools as `tally mcp` (local stdio), so anything
written against one transport works on the other. It accepts a personal API
key or a resource-bound Clerk OAuth access token in the Bearer header.
OAuth must be enabled and configured by the server operator; see
[MCP details](mcp.md). The example below uses an API key.

Point any MCP client at it:

```json
{
  "mcpServers": {
    "tallyhand": {
      "url": "https://tallyhand.example.com/api/mcp",
      "headers": { "Authorization": "Bearer <TALLYHAND_API_TOKEN>" }
    }
  }
}
```

Or with the TypeScript SDK:

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const transport = new StreamableHTTPClientTransport(
  new URL("https://tallyhand.example.com/api/mcp"),
  { requestInit: { headers: { Authorization: `Bearer ${process.env.TALLYHAND_API_TOKEN}` } } },
);
const client = new Client({ name: "my-agent", version: "1.0.0" });
await client.connect(transport);
const { tools } = await client.listTools();
```

Notes:

- Stateless mode: no `Mcp-Session-Id`, every request stands alone — safe
  behind any number of instances or serverless functions.
- Each request is executed with *your* token against this deployment's own
  `/api/v1`, so auth, validation, and rate limits are identical to REST.
- `tally mcp` (stdio) remains the pick for local clients like Claude Code;
  `/api/mcp` is for remote agents that can't spawn a subprocess.

## The core loop: client → time → invoice → cash

```bash
BASE=http://localhost:3000/api/v1
H="Authorization: Bearer $TALLYHAND_API_TOKEN"

# 1. Client (set defaultRate once — invoice line items inherit it)
curl -s -X POST $BASE/clients -H "$H" -H 'Content-Type: application/json' \
  -d '{"name":"Acme Corp","email":"billing@acme.com","defaultRate":150}' | tee /tmp/cli.json
CLI=$(node -e "console.log(require('/tmp/cli.json').data.id)")

# 2. Project under that client
PRJ=$(curl -s -X POST $BASE/projects -H "$H" -H 'Content-Type: application/json' \
  -d "{\"clientId\":\"$CLI\",\"name\":\"Website redesign\"}" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).data.id))")

# 3. Log time (ms epochs; server derives durationMinutes)
curl -s -X POST $BASE/tasks -H "$H" -H 'Content-Type: application/json' \
  -d "{\"projectId\":\"$PRJ\",\"name\":\"API integration\",\"startAt\":1758852000000,\"endAt\":1758859200000,\"tags\":[\"backend\"]}"

# 4. Draft invoice — server fills invoiceNumber, subtotal/total, line-item ids/amounts
INV=$(curl -s -X POST $BASE/invoices -H "$H" -H 'Content-Type: application/json' \
  -d "{\"clientId\":\"$CLI\",\"issueDate\":1758852000000,\"dueDate\":1760061600000,\"lineItems\":[{\"description\":\"Website redesign — September\",\"quantity\":20,\"rate\":150,\"sourceType\":\"manual\"}]}" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).data.id))")

# 5. Send it — flips to sent AND marks linked tasks/expenses billed (atomic, idempotent)
curl -s -X POST $BASE/invoices/$INV/send -H "$H"

# 6. Money arrived
curl -s -X POST $BASE/invoices/$INV/paid -H "$H"
```

## Recurring billing

```bash
# Fixed $2,000/mo retainer fee, starting Oct 1
SCH=$(curl -s -X POST $BASE/recurring-schedules -H "$H" -H 'Content-Type: application/json' \
  -d '{"clientId":"'$CLI'","name":"Acme monthly retainer","mode":"fixed","frequency":"monthly","interval":1,
       "lineItems":[{"description":"Monthly retainer — dev support","quantity":1,"rate":2000}],
       "startDate":"2026-10-01"}' | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).data.id")

# Bill it right now (works even before it's due)
curl -s -X POST $BASE/recurring-schedules/$SCH/run -H "$H"

# Or run everything due (put this on cron — hourly/daily; safe to re-run)
curl -s -X POST $BASE/scheduler/run -H "$H"
```

Unbilled mode (`"mode":"unbilled"`, empty `lineItems`) sweeps the client's
uninvoiced tasks + expenses into a draft each run instead.

## Conventions agents must know

- **Envelopes**: success → `{ data }`, lists add `meta: { limit, nextCursor, total }`;
  errors → `{ error: { code, message, details? } }`.
- **Pagination**: `?limit=` (default 50, max 200), `?cursor=` (opaque base64 from
  `meta.nextCursor`; `null` = last page).
- **Filtering**: `?clientId`, `?projectId`, `?status` (invoices, schedules, retainers),
  `?isBilled=true|false` (tasks, expenses), `?overdue=true` (sent invoices past
  due), `?category` (expenses), `?type` (retainers), `?search` (name substring).
  Snake_case aliases work everywhere: `client_id`, `project_id`, `is_billed`,
  `include_archived`.
- **Date ranges**: `?date_from=` / `?date_to=` accept ms epochs or ISO-8601 strings
  (invalid values → 400).
- **Sorting**: `?sort=<field>` or `?sort=-<field>` for descending. Allowed fields
  are per-entity (e.g. tasks: `startAt,endAt,durationMinutes,name,createdAt`;
  invoices: `issueDate,dueDate,total,invoiceNumber,createdAt`); an invalid field
  → 400 naming the allowed ones.
- **Idempotency**: send `Idempotency-Key: <uuid>` on POST, PATCH, and PUT.
  Retries with the same key replay the stored response instead of
  double-executing. Use it for every mutation in a retry loop.
- **Dry-run previews**: `?dry_run=true` on deletes, invoice send/paid,
  `POST /scheduler/run`, per-schedule runs, creating a schedule, and
  `PATCH /settings` returns what *would* happen without mutating. Dry runs never
  consume idempotency keys. A preview flag anywhere else (`?dryRun=true`, a body
  field, a header, or an operation without a preview) → 400, and nothing happens.
- **Nothing is ignored**: an unknown query parameter or body field → 400 naming
  it, on reads and writes alike.
- **Dates**: millisecond epochs; ISO-8601 strings are accepted and coerced.
- **Money units**: invoice line items are decimal **dollars**; retainer
  `amountCents` is integer **cents**. Don't mix them up.
- **Billing = send**: creating an invoice never marks work billed — only
  `POST /invoices/{id}/send` does. The scheduler is the exception:
  it claims sources at draft-generation time because it runs unattended.
- **Timers**: an `endAt` of `0` (or omitted) means an open/running timer —
  `timer start` in the CLI creates one; `timer stop` patches `endAt`. Otherwise
  `endAt` must be >= `startAt`.


## Reminders and late fees

`POST /api/v1/dunning/run` records the reminders that are due on overdue
invoices and adds the late fee that is due, if any. It emails no one. Nothing
in Tallyhand runs it on a timer: you, your agent or your own scheduler do.
`?dry_run=true`, or `"dryRun": true` in the body, returns the same report and
changes nothing. Any other value, such as `"true"` in quotes, or `dry_run` sent
twice, is refused with a 400 and nothing is done. MCP:
`preview_overdue_reminders`, `run_overdue_reminders`. CLI: `tally reminders`.

**To charge late fees, turn them on in Settings.** Through the API: read
`GET /settings`, then send `PATCH /settings` with the `revision` that read
returned, for a flat fee of 25 dollars
`{"revision":"…","dunning":{"lateFee":{"enabled":true,"type":"flat","amount":25,"currency":"USD"}}}`.
For a percentage, or amounts already recorded in your default currency,
`"enabled": true` with the revision is enough. **If the terms are paused**
(`enabled` is already true but there is no `appliesFrom`: terms saved before fees
worked here), sending `enabled: true` again starts nothing, and the reply says so
in `warnings`: send `enabled: false`, then `enabled: true` with the new revision.
Settings then show `lateFee.appliesFrom`, which only the server sets. Add
`?dry_run=true` to see, in `warnings`, what a change would charge before you
save it. `warnings` is the first field of a reply that has any; the MCP tools
also give each warning as its own text, before the data.

- Only fees that fall due after `appliesFrom` are charged. It moves forward when
  you change the terms or turn reminders back on.
- A fee falls due when the due date and all grace days are over. A due date
  given without a time zone ends 12 hours later, so it has ended everywhere.
- A one-time fee is charged once, ever. A monthly fee is charged once per 30
  days. A run charges only for the 30 days it runs in; a month without a run is
  not charged later, so schedule a run daily or weekly. Two fees are always at
  least 15 days apart, and at least 30 after you change the terms.
- A percentage is taken of the invoice total, including tax, without earlier late
  fees.
- `maxTotal` limits the fees on one invoice, counting any you later deleted from
  it; `null` removes the limit.
- **The type and its amount are one decision.** A change of `type` must bring its
  own `amount` in the same request; otherwise it is refused with a 400, because
  the stored number would mean something else.
- A percentage above 50 is refused as a mistake. If one is already stored, it is
  not charged. Use a flat amount for a larger fee.
- Flat amounts and the limit are in `lateFee.currency`. Invoices in another
  currency get no fee under those terms, and changing your default currency does
  not change it. An invoice that names no currency gets no such fee unless your
  default currency is USD.
- **An amount counts as chosen in a currency only if you enter it or name the
  currency.** Send `currency` with the amounts; it must be your default currency,
  with every amount, or the one they are already in. Without `currency`, a new
  number is taken in your default currency. While fees are on in another
  currency, a new number without `currency` is refused.
- Sending the same number again without `currency` confirms nothing. If an amount
  is recorded in another currency than your default, or was stored before
  currencies were recorded, fees cannot be turned on with it: the request gets a
  400 that says what to send. Saving other terms, such as the grace days, works
  and leaves the amount as it was.
- `enabled: false` always turns late fees off.
- **Fees start only when a save switches `enabled` from false to true.** Sending
  back the `enabled: true` you read does not start them. Paused terms (saved
  before fees worked: `enabled` is true but there is no `appliesFrom`) are turned
  on by sending `enabled: false`, then `enabled: true`. A restored backup turns
  late fees off.
- **Revisions.** `GET /settings` returns a `revision`, and so does every save.
  Send it back as `"revision"` with a change to say which settings the change is
  based on. If the settings changed since, the save is refused with 409
  (`conflict`) and nothing is saved: read them again and decide again.
  - A save **must** carry a current revision if it turns late fees on, changes
    the terms of fees that are on, or turns reminders on while fees are on.
    Without one it gets a 409 that says so. "On" means the late-fee setting,
    whether or not reminders are running yet.
  - Any other save works without a revision, as before, whatever the late-fee
    state: a business name, payment terms, the default currency. Turning fees
    off, or reminders off, never needs one.
- **Reading settings and writing them back** works while fees are off or paused:
  unchanged amounts and `enabled` stay as they are, and nothing is turned on.
  While fees are on, leave out `appliesFrom`, or the request gets a 400. It is
  still safest to send only the fields you change, with the revision you read.
- If a refusal asks for late-fee amounts in a currency, ask the customer for
  them. Do not resend the numbers you read unless the customer confirms them.

Each entry in `invoices` lists `remindersRecorded`, `lateFee`, the new `total`
and `skipped`, with a `reason` code and a `message` for each skip.

**Self-hosting.** SQLite follows the same rules, and late fees already on before
this version also pause until you turn them on again. Postgres and Neon have no
place to keep the history: runs there list the due reminders every time, record
nothing and never charge a fee. Earlier versions added the fee again on every
run there, so check sent invoices for repeated "Late fee" lines.

## Bulk import

```bash
# Up to 200 items per batch; { items: [...] } or a bare JSON array.
# Every item is validated before the first write — one bad item 400s the
# whole batch with per-index details and creates nothing.
curl -s -X POST $BASE/tasks/bulk -H "$H" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: <uuid>' \
  -d '{"items":[{"projectId":"'$PRJ'","name":"Review","startAt":"2026-09-20","endAt":"2026-09-20T01:00:00Z","durationMinutes":60}]}'

curl -s -X POST $BASE/expenses/bulk -H "$H" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: <uuid>' \
  -d '{"items":[{"clientId":"'$CLI'","date":"2026-09-20","amount":42.50,"category":"travel"}]}'
```

## Invoice lifecycle & deletion guards

- Invoices are **always created as drafts** (initial `status` must be omitted or
  `draft`), with no public link. `PATCH /invoices/{id}` does not advance `status` — use
  `POST /invoices/{id}/send` (draft → sent, marks sources billed) then
  `POST /invoices/{id}/paid` (sent → paid). Wrong transitions → 409. Sending
  creates the public link unless `cloudLinkEnabled` is `false` or an earlier link
  was revoked; `PATCH {"cloudLinkEnabled":true}` creates a new one. Sending emails
  no one.
- **Sent and paid invoices are locked**: changing their contents → 409. To correct
  a sent invoice, revise it with `PATCH {"status":"draft"}` on its own, edit, then
  send again. Paid invoices never change.
- A time entry or expense can be on **one** invoice, drafts included; a second
  one → 409. Running timers cannot be billed. `isBilled`/`invoiceId` follow the
  invoice and cannot be set directly. Once the invoice is sent, the entry's time,
  project, amount and client are locked too.
- `subtotal`/`total` are optional, and must match the lines when given (400).
  Invoice numbers are unique (409). Leave `invoiceNumber` out to get the next one
  no invoice uses; a refused invoice uses none up.
- New drafts are priced at the project's rate override, else the rate card in
  force when the work started (project card before client card, matching line
  before card default), else the client's default rate. A card default of 0 means
  the card sets none; a card line of 0 means free. Hours are exact and each
  line rounds half up to the cent once.
- Deletes are guard-railed: clients/projects/tasks/expenses/schedules refuse with
  **409** while related records exist (`error.details` carries per-relation
  counts, e.g. `taskCount`, `invoiceCount`). Only draft invoices can be
  deleted, so revise a sent one first; deleting one unclaims its billed tasks/expenses.
- Preview anything destructive first with `?dry_run=true`.

## Settings worth setting once

```bash
curl -s -X PATCH $BASE/settings -H "$H" -H 'Content-Type: application/json' -d '{
  "business": {"name":"Jane Doe Consulting","email":"jane@example.com",
               "paymentInstructions":"ACH to ..."},
  "invoice": {"numberPrefix":"INV-","paymentTermsDays":30}
}'
```

## Notes & limits

- SQLite, Postgres/Neon and Convex are supported server providers. Back up a
  self-hosted SQLite `.db` file (`TALLYHAND_DB_PATH`) or use your database's
  backup tooling. Cloud export/import/reset currently requires Convex.
- Local browser data and hosted workspace data are separate. Export a backup
  before switching modes; cloud import replaces the destination workspace
  rather than merging it. Import/reset require a current backup revision and
  an exact confirmation phrase. Cloud reset also revokes all personal API keys.
- General outbound workspace-event webhooks and an A2A agent service are not
  available. Discover supported access through
  `/.well-known/integrations.json`; discover guided workflow archives through
  `/.well-known/agent-skills/index.json`.
