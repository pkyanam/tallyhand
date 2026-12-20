import { settingsPatchJsonSchema } from "../../../../../cli/src/settings-schema";
import { WORKSPACE_PATHS } from "./openapi-workspace";
/**
 * Embedded OpenAPI 3.1 document for Tallyhand API v1.
 *
 * Served by `../openapi.json/route.ts`. Kept here (API-owned path) so the
 * agent surface documents filters, sorting, pagination, snake_case aliases,
 * dry-run, idempotency, bulk endpoints, errors, and examples in one place.
 *
 * Agent quick-start:
 * - Auth: personal API key or resource-bound OAuth access token in the
 *   Authorization: Bearer header. Self-hosted single-user servers can use
 *   TALLYHAND_API_TOKEN. GET /health and /openapi.json are public.
 * - Envelope: success -> `{ data, meta? }`, errors ->
 *   `{ error: { code, message, details? } }`.
 * - Lists: `?limit=` (default 50, max 200) + `?cursor=`; response
 *   `meta.nextCursor` is null when done. `?sort=<field>` / `?sort=-<field>`
 *   for descending (invalid field -> 400 naming the allowed fields).
 * - Dates in bodies and `?date_from=`/`?date_to=`: ms epoch or ISO-8601.
 * - Query aliases: snake_case mirrors exist for `client_id`, `project_id`,
 *   `is_billed`, `include_archived`.
 * - Mutations: POST/PATCH/PUT accept `Idempotency-Key`; a replayed key
 *   returns the stored response (200/201) without re-executing.
 * - `?dry_run=true` previews deletes, invoice send/paid, scheduler runs,
 *   and per-schedule runs — nothing is mutated and dry runs never consume
 *   idempotency keys. A preview flag anywhere else is a 400.
 * - An unknown query parameter or body field is a 400 naming it
 *   (src/server/request-input.ts): document a parameter here and declare it
 *   in the route.
 * - Invoice lifecycle is drafts only: create starts as draft (initial
 *   status must be draft/omitted), status changes only via
 *   POST /invoices/{id}/send then POST /invoices/{id}/paid. PATCH
 *   accepts only status "draft", which revises a sent invoice.
 * - Deleting a draft invoice unclaims its billed tasks/expenses.
 * - Deletion guards return 409 with per-relation counts in
 *   error.details when related records exist.
 */
function sessionOperation(summary: string, description = "Requires a signed-in browser session; existing credential controls apply.") {
  return { summary, description, "x-authentication": "session", security: [{ sessionCookie: [] }], responses: { "200": { description: "Success" }, "401": { description: "Session required" }, "403": { description: "Permission or origin denied" }, "503": { description: "Provider unavailable" } } };
}
export const OPENAPI_V1 = {
  openapi: "3.1.0",
  info: {
    title: "Tallyhand API",
    version: "v1",
    description:
      "Local-first freelance time-tracking & invoicing. All agent surfaces " +
      "(REST, CLI, MCP) share these semantics: JSON envelope, bearer token " +
      "auth, idempotent mutations, dry-run previews, and guard-railed deletes.",
  },
  servers: [{ url: "/api/v1", description: "Same-origin API base" }],
  security: [{ bearerAuth: [] }],
  tags: [
    { name: "clients" },
    { name: "projects" },
    { name: "tasks" },
    { name: "expenses" },
    { name: "invoices" },
    { name: "recurring" },
    { name: "retainers" },
    { name: "scheduler" },
    { name: "settings" },
    { name: "meta" },
  ],
  paths: {
    "/financial/grants": {
      get: sessionOperation("List owner-issued financial grants", "Owner browser session only; bearer tokens cannot inspect or issue authority grants. Viewer role denied."),
      post: {
        ...sessionOperation("Issue a separate bounded financial grant", "Owner browser session only. Validate workspace and principal ownership. Explicit account, mode, actions, currency and collection amount limit are required. Grant never follows from general workspace scopes. Cross-origin writes denied."),
        requestBody: { required: true, content: { "application/json": { schema: {
          type: "object", additionalProperties: false,
          required: ["principal", "actions", "accountId", "mode", "currency", "maxMinorUnits"],
          properties: {
            workspaceId: { type: "string" },
            principal: { oneOf: [
              { type: "object", additionalProperties: false, required: ["kind", "tokenId"], properties: { kind: { const: "api-token" }, tokenId: { type: "string", minLength: 1 } } },
              { type: "object", additionalProperties: false, required: ["kind", "userId", "clientId"], properties: { kind: { const: "oauth" }, userId: { type: "string", minLength: 1 }, clientId: { type: "string", minLength: 1 } } },
            ] },
            actions: { type: "array", minItems: 1, items: { type: "string", enum: ["collect", "read", "reconcile"] } },
            accountId: { type: "string", minLength: 1 }, mode: { type: "string", enum: ["test", "live"] },
            currency: { type: "string", enum: ["USD", "EUR"] }, maxMinorUnits: { type: "integer", minimum: 0, maximum: 9007199254740991 },
          },
        } } } },
        responses: { "201": { description: "{ data: FinancialGrant }" }, "400": { description: "Invalid grant" }, "401": { description: "Session required" }, "403": { description: "Owner authority or principal ownership denied" }, "503": { description: "Grant storage unavailable" } },
      },
      delete: {
        ...sessionOperation("Revoke an owner-issued financial grant", "Owner browser session only. Cross-origin writes denied. Revoked grants fail subsequent execution authority checks."),
        parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }],
      },
    },
    "/financial/invoices/{id}": {
      get: {
        tags: ["invoices"], summary: "Read bounded invoice financial history", "x-authentication": "financial_grant", "x-financial-action": "read",
        description: "Owner session or separately granted financial read authority. Bearer callers must provide X-Tally-Financial-Grant; broad workspace scopes alone are insufficient. Returns collection attempts, confirmed Stripe payments, allocations, refund states, manual evidence and paginated audit records. Pending/failed refunds are not confirmed refunds. Stripe collections are not bank balances.",
        security: [{ sessionCookie: [] }, { bearerAuth: [], financialGrant: [] }],
        parameters: [{ $ref: "#/components/parameters/Id" }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } }, { name: "cursor", in: "query", schema: { type: "string", maxLength: 2048 } }],
        responses: { "200": { description: "Invoice financial history", content: { "application/json": { schema: { type: "object", required: ["data"], properties: { data: { $ref: "#/components/schemas/FinancialTimeline" } } } } } }, "400": { description: "Invalid page" }, "403": { description: "Financial authority denied" }, "404": { description: "Invoice not found" }, "503": { description: "Financial backend or connection unavailable" } },
      },
    },
    "/financial/payments": {
      get: {
        tags: ["invoices"], summary: "List bounded workspace Stripe collection records", "x-authentication": "financial_grant", "x-financial-action": "read",
        description: "Separate financial read grant required for bearer callers via X-Tally-Financial-Grant, or owner session. Confirmed collections only; not bank balance or payout records.",
        security: [{ sessionCookie: [] }, { bearerAuth: [], financialGrant: [] }],
        parameters: [{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } }, { name: "cursor", in: "query", schema: { type: "string", maxLength: 2048 } }],
        responses: { "200": { description: "Financial payment page", content: { "application/json": { schema: { type: "object", required: ["data"], properties: { data: { type: "object", required: ["items"], properties: { items: { type: "array", items: { $ref: "#/components/schemas/FinancialPayment" } }, nextCursor: { type: "string" } } } } } } } }, "400": { description: "Invalid page" }, "403": { description: "Financial authority denied" }, "503": { description: "Financial backend or connection unavailable" } },
      },
    },
    "/financial/reconcile": {
      post: {
        tags: ["invoices"], summary: "Recover bounded known financial work", "x-authentication": "financial_grant", "x-financial-action": "reconcile",
        description: "Requires explicit reconcile financial grant or owner session with x-tallyhand-sync: 1. Reads known provider work and applies verified outcomes; never creates new payment/refund operations or blindly retries uncertain checkout creation. Continuation accepts cursor for durable work, payment_cursor for confirmed payments, and provider_cursors as a JSON string map from returned providerCursors. No dry-run support.",
        security: [{ sessionCookie: [] }, { bearerAuth: [], financialGrant: [] }],
        parameters: [{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } }, { name: "cursor", in: "query", schema: { type: "string", maxLength: 2048 } }, { name: "payment_cursor", in: "query", schema: { type: "string", maxLength: 2048 } }, { name: "provider_cursors", in: "query", schema: { type: "string", maxLength: 16384 } }],
        responses: { "200": { description: "{ data: { examined: integer, nextCursor?: string, paymentCursor?: string, providerCursors: object, backlog: boolean } }" }, "400": { description: "Invalid page or missing session CSRF header" }, "403": { description: "Financial authority denied" }, "503": { description: "Recovery unavailable" } },
      },
    },
    ...WORKSPACE_PATHS,
    "/onboarding": {
      get: {
        tags: ["meta"], summary: "Inspect task-specific workspace readiness",
        description: "Time tracking requires no business settings. Invoicing readiness recommends a seller business.name. Missing configuration includes exact fields and machine-actionable steps with required inputs; readiness does not grant authorization or replace operation validation.",
        parameters: [{ name: "intent", in: "query", schema: { type: "string", enum: ["time_tracking", "invoicing"], default: "time_tracking" } }],
        responses: { "200": { description: "Readiness envelope", content: { "application/json": { schema: { type: "object", properties: { data: { $ref: "#/components/schemas/OnboardingReadiness" } } } } } }, "400": { $ref: "#/components/responses/BadRequest" }, "401": { description: "Invalid credentials" }, "403": { description: "OAuth tally:read required" } },
      },
      post: {
        tags: ["settings"], summary: "Configure existing workspace settings for onboarding",
        description: "Apply the existing validated settings patch. Requires tally:write for OAuth; viewer writes remain forbidden. Cookie sessions require x-tallyhand-sync: 1. dryRun=true in the body or dry_run=true in the query validates without mutation or consuming an idempotency key. Nested settings merge with persisted values; no data is fabricated.",
        parameters: [{ $ref: "#/components/parameters/DryRun" }, { $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["settings"], properties: { settings: { $ref: "#/components/schemas/SettingsPatch" }, intent: { type: "string", enum: ["time_tracking", "invoicing"] }, dryRun: { type: "boolean", default: false } } } } } },
        responses: { "200": { description: "Applied: { data: readiness plus settings }; preview: { data: { dryRun: true, valid: true, patch, warnings: [] } }" }, "400": { $ref: "#/components/responses/BadRequest" }, "401": { description: "Invalid credentials" }, "403": { description: "Insufficient scope or read-only role" }, "503": { description: "Settings unavailable" } },
      },
    },
    "/changes": { get: { tags: ["meta"], summary: "Poll the authenticated workspace change revision", description: "Owner-scoped Convex only. Lightweight revision polling; not a change-event stream.", parameters: [{ name: "since", in: "query", schema: { type: "integer", minimum: 0 } }], responses: { "200": { description: "{ data: { available: true, revision, changed: boolean|null, pollAfterMs: 2000 } }" }, "400": { $ref: "#/components/responses/BadRequest" }, "401": { description: "Invalid credentials" }, "403": { description: "Insufficient scope" }, "501": { description: "RECOVERY_UNAVAILABLE: requires Convex storage" } } } },
    "/requests/{key}": { get: { tags: ["meta"], summary: "Inspect an authenticated owner's idempotency receipt", description: "Convex only. Metadata does not disclose stored response bodies. A pending receipt requires reconciliation before retrying a mutation.", parameters: [{ name: "key", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "{ data: { state: pending|complete, status: number|null, createdAt, requiresReconciliation } }" }, "401": { description: "Invalid credentials" }, "403": { description: "Insufficient scope" }, "404": { description: "REQUEST_NOT_FOUND" }, "501": { description: "RECOVERY_UNAVAILABLE: requires Convex storage" } } } },
    "/controls": { get: { tags: ["meta"], summary: "Discover a secure control and its interaction requirements", parameters: [{ name: "control", in: "query", required: true, schema: { type: "string", enum: ["account", "api_keys", "users", "payments", "invoice_pdf", "offline_data", "install_pwa", "notifications"] } }], responses: { "200": { description: "{ data: { control, url, instructions, requiresUserInteraction: true, interaction, agentCanNavigate: true, requiresHumanConsent, requiredPermission, bearerApiAvailable, agentInstructions } }. Browser navigation may be performed by an authorized agent; external and device consent remain enforced." }, "400": { $ref: "#/components/responses/BadRequest" }, "401": { description: "Invalid credentials" }, "403": { description: "OAuth tally:read required" } } } },
    "/capabilities": { get: {
      tags: ["meta"], summary: "Discover caller authorization, operations and backend limits",
      description: "Bearer-authenticated discovery. Reports current verified OAuth scopes or API-token permissions and the caller role; allowedNow is bounded by the backend and role. Session credential controls and provider consent never become bearer grants. Every operation still validates authorization and inputs.",
      responses: { "200": { description: "Capability envelope", content: { "application/json": { schema: { type: "object", properties: { data: { $ref: "#/components/schemas/AgentCapabilities" } } } } } }, "401": { description: "Invalid credentials" }, "403": { description: "OAuth tally:read required" } },
    } },
    "/api-tokens": {
      get: sessionOperation("List the signed-in user's API tokens without secret hashes"),
      post: { ...sessionOperation("Create a personal API token; raw secret returned once", "Session only. Agent may use the authorized secure browser UI. Bearer credentials cannot mint new credentials. Unavailable in single-user mode."), requestBody: { content: { "application/json": { schema: { type: "object", properties: { name: { type: "string", maxLength: 64 } } } } } } },
    },
    "/api-tokens/{id}": { delete: { ...sessionOperation("Revoke the signed-in user's API token"), parameters: [{ $ref: "#/components/parameters/Id" }] } },
    "/oauth-clients": {
      get: sessionOperation("List OAuth integration clients", "Clerk OAuth session only; bearer credentials rejected."),
      post: sessionOperation("Create an OAuth integration client", "Clerk OAuth session only; same-origin writes. Existing provider configuration validation and credential controls apply."),
    },
    "/oauth-clients/{id}": {
      post: { ...sessionOperation("Rotate an OAuth client secret", "Clerk OAuth session only; same-origin write; returned secret requires secure handling."), parameters: [{ $ref: "#/components/parameters/Id" }] },
      delete: { ...sessionOperation("Revoke an OAuth integration client", "Clerk OAuth session only; same-origin write."), parameters: [{ $ref: "#/components/parameters/Id" }] },
    },
    "/stripe/connect/start": { get: sessionOperation("Start Stripe Connect authorization", "Session only; redirects to provider consent. Provider and encryption configuration required.") },
    "/stripe/connect/callback": { get: sessionOperation("Complete Stripe Connect callback", "Session and verified provider state required; provider callback, not a general agent action.") },
    "/stripe/connect/status": { get: sessionOperation("Read Stripe Connect availability and connection status", "Session only; supports SQLite, PostgreSQL, and Convex connection stores.") },
    "/stripe/connect": { delete: sessionOperation("Disconnect Stripe Connect", "Session only; requires x-tallyhand-sync: 1.") },
    "/stripe/payment-links": { post: {
      summary: "Prepare a sent invoice Stripe Checkout link",
      description: "Owner session or separate collect financial grant bound to API-token/OAuth principal, account, mode, currency and amount. Bearer callers provide X-Tally-Financial-Grant. General workspace scopes do not authorize collection. Stable Idempotency-Key required; reuse for retries. Creates a payer link, not confirmed payment. Pending/unknown results require reconciliation rather than a new operation.",
      "x-authentication": "financial_grant", "x-financial-action": "collect",
      security: [{ sessionCookie: [] }, { bearerAuth: [], financialGrant: [] }],
      parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" } }],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["invoiceId"], properties: { invoiceId: { type: "string", minLength: 1 }, cancelUrl: { type: "string", format: "uri" } } } } } },
      responses: { "201": { description: "Checkout link prepared" }, "202": { description: "Pending/uncertain existing attempt; inspect and reconcile" }, "400": { description: "Invalid invoice or operation ID" }, "403": { description: "Financial collection authority denied" }, "409": { description: "Operation fingerprint or invoice conflict" }, "501": { description: "Backend unsupported" }, "503": { description: "Provider or financial backend unavailable" } },
    } },
    "/stripe/webhook": { post: { summary: "Receive a signed Stripe provider webhook", "x-authentication": "provider_signature", security: [], description: "Requires verified stripe-signature; not a caller workspace operation.", responses: { "200": { description: "Webhook processed" }, "400": { description: "Invalid signature or webhook" } } } },
    "/sync/status": { get: { summary: "Probe encrypted sync availability", security: [], description: "Public availability probe; private session details only for the caller's own session.", responses: { "200": { description: "{ data: { signedIn, storage, syncSupported, userId?, cloudCount?, vaultError? } }" } } } },
    "/sync/pull": { get: { ...sessionOperation("Pull encrypted workspace entities", "Encrypted-sync backend required. Accepts session or shared/personal API token; OAuth excluded."), "x-authentication": "session_or_api_token", parameters: [{ name: "since", in: "query", schema: { type: "number" } }, { name: "types", in: "query", schema: { type: "string" } }, { name: "afterId", in: "query", schema: { type: "string" } }] } },
    "/sync/push": { post: { ...sessionOperation("Push validated encrypted workspace entities", "Encrypted-sync backend required. Session or shared/personal API token; OAuth excluded. Requires x-tallyhand-sync: 1; viewers cannot write."), "x-authentication": "session_or_api_token", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["entities"], properties: { entities: { type: "array", maxItems: 5000, items: { type: "object", description: "Encrypted entity validated by the sync route" } } } } } } } } },
    "/health": {
      get: {
        tags: ["meta"],
        security: [],
        summary: "Health check (no auth)",
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Health" },
              },
            },
          },
        },
      },
    },
    "/openapi.json": {
      get: {
        tags: ["meta"],
        security: [],
        summary: "This OpenAPI document (no auth)",
        responses: { "200": { description: "OpenAPI 3.1 document" } },
      },
    },
    "/clients": {
      get: {
        tags: ["clients"],
        summary: "List clients",
        parameters: [
          { $ref: "#/components/parameters/Limit" },
          { $ref: "#/components/parameters/Cursor" },
          { $ref: "#/components/parameters/Search" },
          {
            name: "includeArchived",
            in: "query",
            schema: { type: "boolean" },
            description: "Include archived clients. Alias: include_archived.",
          },
          {
            name: "sort",
            in: "query",
            schema: { type: "string" },
            description: "One of: name, -name, createdAt, -createdAt.",
          },
        ],
        responses: {
          "200": {
            description: "Client list",
            content: {
              "application/json": {
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/Envelope" },
                    {
                      type: "object",
                      properties: {
                        data: {
                          type: "array",
                          items: { $ref: "#/components/schemas/Client" },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
      post: {
        tags: ["clients"],
        summary: "Create a client",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ClientInput" },
            },
          },
        },
        responses: {
          "201": {
            description: "Created",
            content: {
              "application/json": {
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/Envelope" },
                    {
                      type: "object",
                      properties: { data: { $ref: "#/components/schemas/Client" } },
                    },
                  ],
                },
              },
            },
          },
          "400": { $ref: "#/components/responses/BadRequest" },
        },
      },
    },
    "/clients/{id}": {
      get: {
        tags: ["clients"],
        summary: "Get a client",
        parameters: [{ $ref: "#/components/parameters/Id" }],
        responses: {
          "200": {
            description: "Client",
            content: {
              "application/json": {
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/Envelope" },
                    {
                      type: "object",
                      properties: { data: { $ref: "#/components/schemas/Client" } },
                    },
                  ],
                },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      patch: {
        tags: ["clients"],
        summary: "Patch a client",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/IdempotencyKey" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ClientPatch" },
            },
          },
        },
        responses: {
          "200": { description: "Updated client" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        tags: ["clients"],
        summary: "Delete a client",
        description:
          "Refused with 409 (error.details has projectCount, invoiceCount, " +
          "expenseCount, scheduleCount, retainerCount) while related records " +
          "exist. Supports ?dry_run=true.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "204": { description: "Deleted" },
          "200": { description: "Dry-run preview" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/projects": {
      get: {
        tags: ["projects"],
        summary: "List projects",
        parameters: [
          { $ref: "#/components/parameters/Limit" },
          { $ref: "#/components/parameters/Cursor" },
          {
            name: "clientId",
            in: "query",
            schema: { type: "string" },
            description: "Filter by client. Alias: client_id.",
          },
          { $ref: "#/components/parameters/Search" },
          {
            name: "includeArchived",
            in: "query",
            schema: { type: "boolean" },
            description: "False hides archived projects; they are listed by default. Alias: include_archived.",
          },
          {
            name: "sort",
            in: "query",
            schema: { type: "string" },
            description: "One of: name, -name, createdAt, -createdAt.",
          },
        ],
        responses: { "200": { description: "Project list" } },
      },
      post: {
        tags: ["projects"],
        summary: "Create a project",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ProjectInput" },
            },
          },
        },
        responses: {
          "201": { description: "Created" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/projects/{id}": {
      get: {
        tags: ["projects"],
        summary: "Get a project",
        parameters: [{ $ref: "#/components/parameters/Id" }],
        responses: {
          "200": { description: "Project" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      patch: {
        tags: ["projects"],
        summary: "Patch a project",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/IdempotencyKey" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ProjectPatch" },
            },
          },
        },
        responses: {
          "200": { description: "Updated project" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        tags: ["projects"],
        summary: "Delete a project",
        description:
          "Refused with 409 while tasks, expenses, or recurring schedules " +
          "reference it. Supports ?dry_run=true.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "204": { description: "Deleted" },
          "200": { description: "Dry-run preview" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/tasks": {
      get: {
        tags: ["tasks"],
        summary: "List time entries",
        parameters: [
          { $ref: "#/components/parameters/Limit" },
          { $ref: "#/components/parameters/Cursor" },
          {
            name: "projectId",
            in: "query",
            schema: { type: "string" },
            description: "Alias: project_id.",
          },
          {
            name: "clientId",
            in: "query",
            schema: { type: "string" },
            description: "Alias: client_id.",
          },
          {
            name: "isBilled",
            in: "query",
            schema: { type: "boolean" },
            description: "Alias: is_billed.",
          },
          { $ref: "#/components/parameters/DateFrom" },
          { $ref: "#/components/parameters/DateTo" },
          {
            name: "sort",
            in: "query",
            schema: { type: "string" },
            description:
              "One of: startAt, -startAt, endAt, -endAt, durationMinutes, " +
              "-durationMinutes, name, -name, createdAt, -createdAt.",
          },
        ],
        responses: { "200": { description: "Task list" } },
      },
      post: {
        tags: ["tasks"],
        summary: "Create a time entry",
        description:
          "endAt: 0 (or omitted) means an open/running timer. Otherwise " +
          "endAt must be >= startAt.",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/TaskInput" },
              examples: {
                closed: {
                  value: {
                    projectId: "prj_1",
                    name: "Design review",
                    startAt: 1758326400000,
                    endAt: 1758330000000,
                    durationMinutes: 60,
                    tags: ["design"],
                  },
                },
                openTimer: {
                  value: { projectId: "prj_1", name: "Deep work", startAt: 1758330000000, endAt: 0 },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "Created" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/tasks/{id}": {
      get: {
        tags: ["tasks"],
        summary: "Get a time entry",
        parameters: [{ $ref: "#/components/parameters/Id" }],
        responses: {
          "200": { description: "Task" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      patch: {
        tags: ["tasks"],
        summary: "Patch a time entry",
        description:
          "Same endAt rule as create: 0 = open timer, otherwise endAt >= " +
          "startAt. Accepts Idempotency-Key.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/IdempotencyKey" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/TaskPatch" },
            },
          },
        },
        responses: {
          "200": { description: "Updated task" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        tags: ["tasks"],
        summary: "Delete a time entry",
        description:
          "Refused with 409 when the task is billed. Supports ?dry_run=true.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "204": { description: "Deleted" },
          "200": { description: "Dry-run preview" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/tasks/bulk": {
      post: {
        tags: ["tasks"],
        summary: "Bulk-create time entries (max 200)",
        description:
          "Accepts { items: [...] } or a bare JSON array. Every item is " +
          "validated before the first write (schema + projectId exists + " +
          "endAt rule); any failure returns 400 with per-index details and " +
          "creates nothing. The whole batch shares one Idempotency-Key.",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                anyOf: [
                  {
                    type: "object",
                    required: ["items"],
                    properties: {
                      items: {
                        type: "array",
                        maxItems: 200,
                        items: { $ref: "#/components/schemas/TaskInput" },
                      },
                    },
                  },
                  {
                    type: "array",
                    maxItems: 200,
                    items: { $ref: "#/components/schemas/TaskInput" },
                  },
                ],
              },
            },
          },
        },
        responses: {
          "201": { description: "All items created" },
          "400": { $ref: "#/components/responses/BadRequest" },
        },
      },
    },
    "/expenses": {
      get: {
        tags: ["expenses"],
        summary: "List expenses",
        parameters: [
          { $ref: "#/components/parameters/Limit" },
          { $ref: "#/components/parameters/Cursor" },
          {
            name: "clientId",
            in: "query",
            schema: { type: "string" },
            description: "Alias: client_id.",
          },
          {
            name: "projectId",
            in: "query",
            schema: { type: "string" },
            description: "Alias: project_id.",
          },
          { name: "category", in: "query", schema: { type: "string" } },
          {
            name: "isBilled",
            in: "query",
            schema: { type: "boolean" },
            description: "Alias: is_billed.",
          },
          { $ref: "#/components/parameters/DateFrom" },
          { $ref: "#/components/parameters/DateTo" },
          {
            name: "sort",
            in: "query",
            schema: { type: "string" },
            description:
              "One of: date, -date, amount, -amount, category, -category, " +
              "createdAt, -createdAt.",
          },
        ],
        responses: { "200": { description: "Expense list" } },
      },
      post: {
        tags: ["expenses"],
        summary: "Create an expense",
        description: "Money is in dollars (amount, rate); only *Cents fields are integer cents.",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ExpenseInput" },
            },
          },
        },
        responses: {
          "201": { description: "Created" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/expenses/{id}": {
      get: {
        tags: ["expenses"],
        summary: "Get an expense",
        parameters: [{ $ref: "#/components/parameters/Id" }],
        responses: {
          "200": { description: "Expense" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      patch: {
        tags: ["expenses"],
        summary: "Patch an expense",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/IdempotencyKey" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ExpensePatch" },
            },
          },
        },
        responses: {
          "200": { description: "Updated expense" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        tags: ["expenses"],
        summary: "Delete an expense",
        description:
          "Refused with 409 when the expense is billed. Supports ?dry_run=true.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "204": { description: "Deleted" },
          "200": { description: "Dry-run preview" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/expenses/bulk": {
      post: {
        tags: ["expenses"],
        summary: "Bulk-create expenses (max 200)",
        description:
          "Same validated-before-write contract as /tasks/bulk. Accepts " +
          "{ items: [...] } or a bare JSON array.",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                anyOf: [
                  {
                    type: "object",
                    required: ["items"],
                    properties: {
                      items: {
                        type: "array",
                        maxItems: 200,
                        items: { $ref: "#/components/schemas/ExpenseInput" },
                      },
                    },
                  },
                  {
                    type: "array",
                    maxItems: 200,
                    items: { $ref: "#/components/schemas/ExpenseInput" },
                  },
                ],
              },
            },
          },
        },
        responses: {
          "201": { description: "All items created" },
          "400": { $ref: "#/components/responses/BadRequest" },
        },
      },
    },
    "/invoices": {
      get: {
        tags: ["invoices"],
        summary: "List invoices",
        parameters: [
          { $ref: "#/components/parameters/Limit" },
          { $ref: "#/components/parameters/Cursor" },
          {
            name: "clientId",
            in: "query",
            schema: { type: "string" },
            description: "Alias: client_id.",
          },
          {
            name: "status",
            in: "query",
            schema: { type: "string", enum: ["draft", "sent", "paid"] },
          },
          {
            name: "overdue",
            in: "query",
            schema: { type: "boolean" },
            description: "Only sent invoices past their due date.",
          },
          { $ref: "#/components/parameters/DateFrom" },
          { $ref: "#/components/parameters/DateTo" },
          {
            name: "sort",
            in: "query",
            schema: { type: "string" },
            description:
              "One of: issueDate, -issueDate, dueDate, -dueDate, total, " +
              "-total, invoiceNumber, -invoiceNumber, createdAt, -createdAt.",
          },
        ],
        responses: { "200": { description: "Invoice list" } },
      },
      post: {
        tags: ["invoices"],
        summary: "Draft an invoice",
        description:
          "Always creates a draft. An initial status other than draft/omitted " +
          "is rejected with 400. Line items may reference tasks/expenses via " +
          "sourceType + sourceId; those are marked billed only when the " +
          "invoice is sent.",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/InvoiceInput" },
              examples: {
                draft: {
                  value: {
                    clientId: "cli_1",
                    issueDate: 1758326400000,
                    dueDate: 1760918400000,
                    lineItems: [
                      {
                        description: "Design work",
                        quantity: 10,
                        rate: 150,
                        sourceType: "task",
                        sourceId: "tsk_1",
                      },
                    ],
                  },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "Draft created" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/invoices/{id}": {
      get: {
        tags: ["invoices"],
        summary: "Get an invoice",
        parameters: [{ $ref: "#/components/parameters/Id" }],
        responses: {
          "200": { description: "Invoice" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      patch: {
        tags: ["invoices"],
        summary: "Edit a draft invoice, or revise a sent one",
        description:
          "Sent invoices are locked (409): send only {\"status\":\"draft\"} to revise one, " +
          "then edit and send again. Paid invoices never change. Use /send and /paid to move forward. " +
          "Accepts Idempotency-Key.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/IdempotencyKey" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/InvoicePatch" },
            },
          },
        },
        responses: {
          "200": { description: "Updated invoice" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        tags: ["invoices"],
        summary: "Delete a draft invoice",
        description:
          "Only drafts can be deleted (409 otherwise). Deleting a draft " +
          "unclaims its billed tasks/expenses. Supports ?dry_run=true.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "204": { description: "Deleted" },
          "200": { description: "Dry-run preview" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/invoices/{id}/pdf": {
      get: { tags: ["invoices"], summary: "Download the saved invoice PDF without changing its status",
        parameters: [{ $ref: "#/components/parameters/Id" }],
        responses: { "200": { description: "Invoice PDF", content: { "application/pdf": { schema: { type: "string", format: "binary" } } } }, "404": { description: "Invoice not found" } } },
    },
    "/invoices/{id}/share": {
      post: { tags: ["invoices"], summary: "Enable or disable the invoice's cloud link",
        description: "Enabled links expose the saved invoice and PDF to anyone with the URL. Disable revokes previous links. Re-enable issues a fresh link.",
        parameters: [{ $ref: "#/components/parameters/Id" }, { $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["enabled"], properties: { enabled: { type: "boolean" } } } } } },
        responses: { "200": { description: "Sharing state and shareUrl/pdfUrl" }, "404": { description: "Invoice not found" } } },
    },
    "/invoices/{id}/send": {
      post: {
        tags: ["invoices"],
        summary: "Send an invoice (draft -> sent)",
        description:
          "Marks referenced tasks/expenses billed. Refused with 409 on a " +
          "paid invoice. Supports ?dry_run=true (previews wouldSetStatus and " +
          "wouldMarkBilled without mutating).",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "200": { description: "Sent" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/invoices/{id}/paid": {
      post: {
        tags: ["invoices"],
        summary: "Mark an invoice paid (sent -> paid)",
        description:
          "Requires sent status first (409 on draft). Supports ?dry_run=true.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "200": { description: "Marked paid" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/recurring-schedules": {
      get: {
        tags: ["recurring"],
        summary: "List recurring schedules",
        parameters: [
          { $ref: "#/components/parameters/Limit" },
          { $ref: "#/components/parameters/Cursor" },
          {
            name: "status",
            in: "query",
            schema: { type: "string", enum: ["active", "paused", "ended"] },
          },
          {
            name: "clientId",
            in: "query",
            schema: { type: "string" },
            description: "Alias: client_id.",
          },
          {
            name: "sort",
            in: "query",
            schema: { type: "string" },
            description: "One of: nextRunAt, -nextRunAt, name, -name, createdAt, -createdAt.",
          },
        ],
        responses: { "200": { description: "Schedule list" } },
      },
      post: {
        tags: ["recurring"],
        summary: "Create a recurring schedule",
        description:
          "mode=fixed generates a draft invoice each run; mode=unbilled " +
          "sweeps unbilled tasks/expenses for the client into a draft. " +
          "Supports ?dry_run=true, which validates without creating.",
        parameters: [{ $ref: "#/components/parameters/DryRun" }, { $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RecurringScheduleInput" },
            },
          },
        },
        responses: {
          "201": { description: "Created" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/recurring-schedules/{id}": {
      get: {
        tags: ["recurring"],
        summary: "Get a recurring schedule",
        parameters: [{ $ref: "#/components/parameters/Id" }],
        responses: {
          "200": { description: "Schedule" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      patch: {
        tags: ["recurring"],
        summary: "Patch a recurring schedule",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/IdempotencyKey" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RecurringSchedulePatch" },
            },
          },
        },
        responses: {
          "200": { description: "Updated schedule" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        tags: ["recurring"],
        summary: "Delete a recurring schedule",
        description:
          "Refused with 409 while a retainer references it. Supports " +
          "?dry_run=true.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "204": { description: "Deleted" },
          "200": { description: "Dry-run preview" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/recurring-schedules/{id}/run": {
      post: {
        tags: ["recurring"],
        summary: "Force-run one schedule",
        description:
          "Generates now even if not due. Supports ?dry_run=true " +
          "(previews wouldCreateInvoice and occurrence counts).",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "200": { description: "Run result" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/retainers": {
      get: {
        tags: ["retainers"],
        summary: "List retainers",
        parameters: [
          { $ref: "#/components/parameters/Limit" },
          { $ref: "#/components/parameters/Cursor" },
          {
            name: "status",
            in: "query",
            schema: { type: "string", enum: ["active", "paused", "depleted", "ended"] },
          },
          {
            name: "clientId",
            in: "query",
            schema: { type: "string" },
            description: "Alias: client_id.",
          },
          {
            name: "type",
            in: "query",
            schema: { type: "string", enum: ["prepaid-hours", "monthly-fee"] },
          },
          {
            name: "sort",
            in: "query",
            schema: { type: "string" },
            description: "One of: startDate, -startDate, name, -name, createdAt, -createdAt.",
          },
        ],
        responses: { "200": { description: "Retainer list" } },
      },
      post: {
        tags: ["retainers"],
        summary: "Create a retainer",
        description:
          "amountCents is integer cents (unlike the rest of the API, which " +
          "uses dollars). Optional recurringScheduleId links an auto-renewing " +
          "retainer to its schedule.",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RetainerInput" },
            },
          },
        },
        responses: {
          "201": { description: "Created" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/retainers/{id}": {
      get: {
        tags: ["retainers"],
        summary: "Get a retainer",
        parameters: [{ $ref: "#/components/parameters/Id" }],
        responses: {
          "200": { description: "Retainer" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      patch: {
        tags: ["retainers"],
        summary: "Patch a retainer",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/IdempotencyKey" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RetainerPatch" },
            },
          },
        },
        responses: {
          "200": { description: "Updated retainer" },
          "400": { $ref: "#/components/responses/BadRequest" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        tags: ["retainers"],
        summary: "Delete a retainer",
        description: "Supports ?dry_run=true.",
        parameters: [
          { $ref: "#/components/parameters/Id" },
          { $ref: "#/components/parameters/DryRun" },
        ],
        responses: {
          "204": { description: "Deleted" },
          "200": { description: "Dry-run preview" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/scheduler/run": {
      post: {
        tags: ["scheduler"],
        summary: "Run due recurring schedules",
        description:
          "Generates draft invoices for every due schedule and advances " +
          "their nextRunAt. Safe to call repeatedly — nothing due means " +
          "nothing generated. Supports ?dry_run=true (previews due " +
          "schedules without creating or advancing).",
        parameters: [{ $ref: "#/components/parameters/DryRun" }],
        responses: {
          "200": {
            description: "Run results",
            content: {
              "application/json": {
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/Envelope" },
                    {
                      type: "object",
                      properties: {
                        data: {
                          type: "object",
                          properties: {
                            generated: {
                              type: "array",
                              items: { type: "string" },
                              description: "Invoice ids created this run.",
                            },
                            results: {
                              type: "array",
                              items: {
                                type: "object",
                                properties: {
                                  scheduleId: { type: "string" },
                                  invoiceId: { type: ["string", "null"] },
                                  nextRunAt: { type: "number" },
                                  occurrences: { type: "number" },
                                },
                              },
                            },
                            dryRun: { type: "boolean" },
                            due: {
                              type: "array",
                              description: "Dry-run preview entries.",
                              items: {
                                type: "object",
                                properties: {
                                  scheduleId: { type: "string" },
                                  wouldCreateInvoice: { type: "boolean" },
                                  occurrences: { type: "number" },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
    "/settings": {
      get: {
        tags: ["settings"],
        summary: "Get server settings",
        responses: { "200": { description: "Settings, with `revision`: send it back with a change to say which settings it is based on" } },
      },
      patch: {
        tags: ["settings"],
        summary: "Update server settings",
        description: "Nested objects merge key-wise. Send the `revision` a read returned: a save naming a revision is refused with 409 if the settings changed since. A save that turns late fees on, changes the terms of fees that are on, or turns reminders on while fees are on must name a current revision; any other save needs none. The reply holds the saved settings, their new `revision`, and `warnings` when the save did less than it may seem to.",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }, { $ref: "#/components/parameters/DryRun" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SettingsPatch" },
            },
          },
        },
        responses: {
          "200": { description: "Updated settings" },
          "400": { $ref: "#/components/responses/BadRequest" },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      financialGrant: { type: "apiKey", in: "header", name: "X-Tally-Financial-Grant", description: "Separate revocable owner-issued financial grant bound to principal, account, mode and action; broad workspace scope is insufficient." },
      sessionCookie: { type: "apiKey", in: "cookie", name: "tally_session", description: "Authenticated browser session (builtin cookie or Clerk-managed session); bearer credentials do not substitute." },
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "opaque", description: "Personal API key or resource-bound OAuth access token. Hosted OAuth requires resource <origin>/api/mcp and tally:read/write/manage scopes. Browser-session JWTs are not OAuth access tokens." },
    },
    parameters: {
      Id: {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string" },
      },
      Limit: {
        name: "limit",
        in: "query",
        schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      Cursor: {
        name: "cursor",
        in: "query",
        schema: { type: "string" },
        description: "Opaque cursor; follow meta.nextCursor until null.",
      },
      Search: {
        name: "search",
        in: "query",
        schema: { type: "string" },
        description: "Case-insensitive substring match on name (and email/notes where present).",
      },
      DateFrom: {
        name: "date_from",
        in: "query",
        schema: { type: "string" },
        description: "ms epoch or ISO-8601; invalid values -> 400.",
      },
      DateTo: {
        name: "date_to",
        in: "query",
        schema: { type: "string" },
        description: "ms epoch or ISO-8601; invalid values -> 400.",
      },
      DryRun: {
        name: "dry_run",
        in: "query",
        schema: { type: "boolean" },
        description:
          "Preview only: returns what would happen without mutating. " +
          "Dry runs never consume idempotency keys. Any other spelling or place " +
          "for this flag is refused with 400.",
      },
      IdempotencyKey: {
        name: "Idempotency-Key",
        in: "header",
        schema: { type: "string" },
        description:
          "Optional client token (uuid recommended). Replaying a key " +
          "returns the stored response without re-executing.",
      },
    },
    responses: {
      BadRequest: {
        description: "Validation failed",
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/Error" } },
        },
      },
      NotFound: {
        description: "Not found",
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/Error" } },
        },
      },
      Conflict: {
        description: "Lifecycle or referential guard refused the change",
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/Error" } },
        },
      },
      Unauthorized: {
        description: "Missing/invalid bearer token",
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/Error" } },
        },
      },
    },
    schemas: {
      InvoiceManualPaymentAssertion: {
        type: "object", additionalProperties: false,
        required: ["source", "recordedAt", "actorId", "total", "currency"],
        description: "Atomic invoice projection recording a user marking paid. Original invoice currency/total retained; not a Stripe collection or verified bank receipt.",
        properties: { source: { const: "manual" }, recordedAt: { type: "integer" }, actorId: { type: "string" }, total: { type: "number" }, currency: { type: "string" } },
      },
      FinancialMoney: {
        type: "object", required: ["currency", "minorUnits"], additionalProperties: false,
        properties: { currency: { type: "string", enum: ["USD", "EUR"] }, minorUnits: { type: "integer", minimum: 0, maximum: 9007199254740991 } },
      },
      FinancialScope: {
        type: "object", required: ["userId", "workspaceId", "provider", "accountId", "mode"],
        properties: { userId: { type: "string" }, workspaceId: { type: "string" }, provider: { const: "stripe" }, accountId: { type: "string" }, mode: { type: "string", enum: ["test", "live"] } },
      },
      FinancialInvoiceSnapshot: {
        type: "object", required: ["invoiceId", "revision", "fingerprint", "money"],
        properties: { invoiceId: { type: "string" }, revision: { type: "string" }, fingerprint: { type: "string" }, money: { $ref: "#/components/schemas/FinancialMoney" } },
      },
      FinancialPayment: {
        type: "object", required: ["id", "scope", "invoice", "attemptId", "providerPaymentId", "money", "confirmedAt"],
        properties: { id: { type: "string" }, scope: { $ref: "#/components/schemas/FinancialScope" }, invoice: { $ref: "#/components/schemas/FinancialInvoiceSnapshot" }, attemptId: { type: "string" }, providerPaymentId: { type: "string" }, money: { $ref: "#/components/schemas/FinancialMoney" }, confirmedAt: { type: "integer" } },
      },
      FinancialRefund: {
        type: "object", required: ["id", "scope", "paymentId", "providerPaymentId", "providerRefundId", "money", "state", "updatedAt"],
        properties: { id: { type: "string" }, scope: { $ref: "#/components/schemas/FinancialScope" }, paymentId: { type: "string" }, providerPaymentId: { type: "string" }, providerRefundId: { type: "string" }, money: { $ref: "#/components/schemas/FinancialMoney" }, state: { type: "string", enum: ["pending", "failed", "confirmed"] }, updatedAt: { type: "integer" }, failure: { type: "string" } },
      },
      FinancialTimeline: {
        type: "object", required: ["attempts", "payments", "allocations", "refunds", "manualEvidence", "audit"],
        properties: {
          manualAssertion: { $ref: "#/components/schemas/InvoiceManualPaymentAssertion", description: "Owner-only invoice projection separate from provider ledger evidence." },
          invoiceStatus: { type: "string", enum: ["draft", "sent", "paid"], description: "Owner-only lifecycle status. Paid without provider/manual evidence has unknown provenance." },
          attempts: { type: "array", items: { type: "object", required: ["id", "state", "scope", "invoice"], properties: { id: { type: "string" }, state: { type: "string", enum: ["prepared", "dispatching", "pending", "unknown", "confirmed", "failed"] }, scope: { $ref: "#/components/schemas/FinancialScope" }, invoice: { $ref: "#/components/schemas/FinancialInvoiceSnapshot" } } } },
          payments: { type: "array", items: { $ref: "#/components/schemas/FinancialPayment" } },
          refunds: { type: "array", items: { $ref: "#/components/schemas/FinancialRefund" } },
          allocations: { type: "array", items: { type: "object", required: ["id", "paymentId", "invoiceId", "money"], properties: { id: { type: "string" }, paymentId: { type: "string" }, invoiceId: { type: "string" }, money: { $ref: "#/components/schemas/FinancialMoney" } } } },
          manualEvidence: { type: "array", description: "Owner-only manual assertions; never provider confirmations", items: { type: "object", required: ["id", "invoiceId", "money", "note", "recordedAt"], properties: { id: { type: "string" }, invoiceId: { type: "string" }, money: { $ref: "#/components/schemas/FinancialMoney" }, note: { type: "string" }, recordedAt: { type: "integer" } } } },
          audit: { type: "object", required: ["items"], properties: { items: { type: "array", items: { type: "object" } }, nextCursor: { type: "string" } } },
        },
      },
      Envelope: {
        type: "object",
        properties: {
          meta: {
            type: "object",
            properties: {
              nextCursor: { type: ["string", "null"] },
              limit: { type: "number" },
            },
          },
        },
      },
      Error: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["code", "message"],
            properties: {
              code: {
                type: "string",
                enum: [
                  "unauthorized",
                  "api_disabled",
                  "bad_request",
                  "not_found",
                  "conflict",
                  "validation",
                ],
              },
              message: { type: "string" },
              details: { description: "Per-index or per-relation details." },
            },
          },
        },
      },
      Health: {
        type: "object",
        properties: { data: { type: "object", properties: { status: { type: "string" } } } },
      },
      Client: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          email: { type: "string" },
          address: { type: "string" },
          defaultRate: { type: "number", description: "Dollars per hour." },
          notes: { type: "string" },
          archived: { type: "boolean" },
          createdAt: { type: "number" },
          updatedAt: { type: "number" },
        },
      },
      ClientInput: {
        type: "object",
        required: ["name"],
        properties: {
          id: { type: "string", description: "Optional custom id." },
          name: { type: "string" },
          email: { type: "string", format: "email" },
          address: { type: "string" },
          defaultRate: { type: "number", minimum: 0 },
          notes: { type: "string" },
          archived: { type: "boolean" },
        },
      },
      ClientPatch: {
        type: "object",
        properties: {
          name: { type: "string" },
          email: { type: "string", format: "email" },
          address: { type: "string" },
          defaultRate: { type: "number", minimum: 0 },
          notes: { type: "string" },
          archived: { type: "boolean" },
        },
      },
      Project: {
        type: "object",
        properties: {
          id: { type: "string" },
          clientId: { type: "string" },
          name: { type: "string" },
          rateOverride: { type: "number", description: "Dollars per hour." },
          archived: { type: "boolean" },
          createdAt: { type: "number" },
          updatedAt: { type: "number" },
        },
      },
      ProjectInput: {
        type: "object",
        required: ["clientId", "name"],
        properties: {
          id: { type: "string" },
          clientId: { type: "string" },
          name: { type: "string" },
          rateOverride: { type: "number", minimum: 0 },
          archived: { type: "boolean" },
        },
      },
      ProjectPatch: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          name: { type: "string" },
          rateOverride: { type: "number", minimum: 0 },
          archived: { type: "boolean" },
        },
      },
      Task: {
        type: "object",
        properties: {
          id: { type: "string" },
          projectId: { type: "string" },
          name: { type: "string" },
          startAt: { type: "number", description: "ms epoch." },
          endAt: { type: "number", description: "ms epoch; 0 = open/running timer." },
          durationMinutes: { type: "number" },
          notes: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          isBilled: { type: "boolean" },
          invoiceId: { type: "string" },
          createdAt: { type: "number" },
          updatedAt: { type: "number" },
        },
      },
      TaskInput: {
        type: "object",
        required: ["projectId", "name", "startAt", "endAt"],
        properties: {
          id: { type: "string" },
          projectId: { type: "string" },
          name: { type: "string" },
          startAt: { type: "number" },
          endAt: { type: "number", description: "0 = open timer; otherwise >= startAt." },
          durationMinutes: { type: "number", minimum: 0 },
          notes: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          isBilled: { type: "boolean" },
        },
      },
      TaskPatch: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          name: { type: "string" },
          startAt: { type: "number" },
          endAt: { type: "number" },
          durationMinutes: { type: "number", minimum: 0 },
          notes: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          isBilled: { type: "boolean" },
        },
      },
      Expense: {
        type: "object",
        properties: {
          id: { type: "string" },
          clientId: { type: "string" },
          projectId: { type: "string" },
          date: { type: "number", description: "ms epoch." },
          amount: { type: "number", description: "Dollars." },
          category: { type: "string" },
          note: { type: "string" },
          receiptB64: { type: "string" },
          isBilled: { type: "boolean" },
          invoiceId: { type: "string" },
          createdAt: { type: "number" },
          updatedAt: { type: "number" },
        },
      },
      ExpenseInput: {
        type: "object",
        required: ["date", "amount", "category"],
        properties: {
          id: { type: "string" },
          clientId: { type: "string" },
          projectId: { type: "string" },
          date: { type: "number" },
          amount: { type: "number", minimum: 0 },
          category: { type: "string" },
          note: { type: "string" },
          receiptB64: { type: "string" },
          isBilled: { type: "boolean" },
        },
      },
      ExpensePatch: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          projectId: { type: "string" },
          date: { type: "number" },
          amount: { type: "number", minimum: 0 },
          category: { type: "string" },
          note: { type: "string" },
          receiptB64: { type: "string" },
          isBilled: { type: "boolean" },
        },
      },
      LineItem: {
        type: "object",
        properties: {
          id: { type: "string" },
          description: { type: "string" },
          quantity: { type: "number" },
          rate: { type: "number", description: "Dollars." },
          amount: { type: "number" },
          markupPercent: { type: "number" },
          sourceType: { type: "string", enum: ["task", "expense", "manual"] },
          sourceId: { type: "string" },
          taxRate: { type: "number", description: "Per-line tax rate, percent." },
          taxLabel: { type: "string" },
        },
      },
      LineItemInput: {
        type: "object",
        required: ["description", "quantity", "rate"],
        properties: {
          id: { type: "string" },
          description: { type: "string" },
          quantity: { type: "number", minimum: 0 },
          rate: { type: "number", minimum: 0 },
          amount: { type: "number", minimum: 0 },
          markupPercent: { type: "number" },
          sourceType: { type: "string", enum: ["task", "expense", "manual"] },
          sourceId: { type: "string" },
          taxRate: { type: "number", minimum: 0, maximum: 100 },
          taxLabel: { type: "string" },
        },
      },
      Invoice: {
        type: "object",
        properties: {
          manualPaymentAssertion: { $ref: "#/components/schemas/InvoiceManualPaymentAssertion", readOnly: true },
          cloudLinkEnabled: { type: "boolean", description: "Whether sending the invoice creates its public link (default true). Drafts have no link." },
          shareUrl: { type: ["string", "null"], description: "Canonical public URL on create/get/update responses." },
          pdfUrl: { type: ["string", "null"], description: "Direct public PDF URL; null when sharing is disabled or unavailable." },
          id: { type: "string" },
          clientId: { type: "string" },
          invoiceNumber: { type: "string" },
          issueDate: { type: "number" },
          dueDate: { type: "number" },
          status: { type: "string", enum: ["draft", "sent", "paid"] },
          lineItems: { type: "array", items: { $ref: "#/components/schemas/LineItem" } },
          subtotal: { type: "number" },
          total: { type: "number", description: "Dollars." },
          notes: { type: "string" },
          publicToken: { type: "string" },
          currency: { type: "string", description: "ISO 4217 code." },
          taxRegion: { type: "string", enum: ["US", "EU"] },
          sellerTaxId: { type: "string" },
          sellerTaxIdLabel: { type: "string" },
          buyerTaxId: { type: "string" },
          sellerEmailVisible: { type: "boolean" },
          buyerEmailVisible: { type: "boolean" },
          serviceStart: { type: "number" },
          serviceEnd: { type: "number" },
          invoiceType: { type: "string" },
          paymentMethod: { type: "string" },
          paymentUrl: { type: "string" },
          bankAccount: { type: "string" },
          swiftBic: { type: "string" },
          qrEnabled: { type: "boolean" },
          qrPayload: { type: "string" },
          qrDescription: { type: "string" },
          amountInWords: { type: "boolean" },
          template: { type: "string", enum: ["default", "stripe"] },
          createdAt: { type: "number" },
          updatedAt: { type: "number" },
        },
      },
      InvoiceInput: {
        type: "object",
        required: ["clientId", "issueDate", "lineItems"],
        properties: {
          cloudLinkEnabled: { type: "boolean", description: "Whether sending the invoice creates its public link (default true). Drafts have no link." },
          id: { type: "string" },
          clientId: { type: "string" },
          invoiceNumber: { type: "string" },
          issueDate: { type: "number" },
          dueDate: { type: "number" },
          status: {
            type: "string",
            enum: ["draft", "sent", "paid"],
            description: "Only draft (or omitted) is accepted on create.",
          },
          lineItems: { type: "array", items: { $ref: "#/components/schemas/LineItemInput" } },
          subtotal: { type: "number", minimum: 0 },
          total: { type: "number", minimum: 0 },
          notes: { type: "string" },
          publicToken: { type: "string" },
          currency: { type: "string", description: "ISO 4217 code. Defaults to the workspace default currency." },
          taxRegion: { type: "string", enum: ["US", "EU"], description: "US = sales tax, Letter. EU = VAT, A4, SEPA QR." },
          sellerTaxId: { type: "string" },
          sellerTaxIdLabel: { type: "string" },
          buyerTaxId: { type: "string" },
          sellerEmailVisible: { type: "boolean" },
          buyerEmailVisible: { type: "boolean" },
          serviceStart: { type: "number" },
          serviceEnd: { type: "number" },
          invoiceType: { type: "string" },
          paymentMethod: { type: "string" },
          paymentUrl: { type: "string" },
          bankAccount: { type: "string", description: "IBAN for EU invoices." },
          swiftBic: { type: "string" },
          qrEnabled: { type: "boolean" },
          qrPayload: { type: "string" },
          qrDescription: { type: "string" },
          amountInWords: { type: "boolean" },
          template: { type: "string", enum: ["default", "stripe"] },
        },
      },
      InvoicePatch: {
        type: "object",
        description: "Only drafts can be edited. The one status accepted is \"draft\", sent on its own, which revises a sent invoice; use /send and /paid to move forward.",
        properties: {
          cloudLinkEnabled: { type: "boolean", description: "true creates the public link now; false revokes it." },
          status: { type: "string", enum: ["draft"] },
          clientId: { type: "string" },
          invoiceNumber: { type: "string" },
          issueDate: { type: "number" },
          dueDate: { type: "number" },
          lineItems: { type: "array", items: { $ref: "#/components/schemas/LineItemInput" } },
          subtotal: { type: "number", minimum: 0 },
          total: { type: "number", minimum: 0 },
          notes: { type: "string" },
          currency: { type: "string" },
          taxRegion: { type: "string", enum: ["US", "EU"] },
          sellerTaxId: { type: "string" },
          sellerTaxIdLabel: { type: "string" },
          buyerTaxId: { type: "string" },
          sellerEmailVisible: { type: "boolean" },
          buyerEmailVisible: { type: "boolean" },
          serviceStart: { type: "number" },
          serviceEnd: { type: "number" },
          invoiceType: { type: "string" },
          paymentMethod: { type: "string" },
          paymentUrl: { type: "string" },
          bankAccount: { type: "string" },
          swiftBic: { type: "string" },
          qrEnabled: { type: "boolean" },
          qrPayload: { type: "string" },
          qrDescription: { type: "string" },
          amountInWords: { type: "boolean" },
          template: { type: "string", enum: ["default", "stripe"] },
        },
      },
      RecurringSchedule: {
        type: "object",
        properties: {
          id: { type: "string" },
          clientId: { type: "string" },
          projectId: { type: "string" },
          name: { type: "string" },
          mode: { type: "string", enum: ["fixed", "unbilled"] },
          frequency: { type: "string", enum: ["weekly", "monthly", "quarterly", "yearly"] },
          interval: { type: "number" },
          lineItems: { type: "array", items: { $ref: "#/components/schemas/LineItem" } },
          startDate: { type: "number" },
          endDate: { type: "number" },
          maxOccurrences: { type: "number" },
          occurrences: { type: "number" },
          nextRunAt: { type: "number" },
          lastRunAt: { type: "number" },
          status: { type: "string", enum: ["active", "paused", "ended"] },
          notes: { type: "string" },
          createdAt: { type: "number" },
          updatedAt: { type: "number" },
        },
      },
      RecurringScheduleInput: {
        type: "object",
        required: ["clientId", "name", "mode", "frequency", "interval", "lineItems", "startDate"],
        properties: {
          id: { type: "string" },
          clientId: { type: "string" },
          projectId: { type: "string" },
          name: { type: "string" },
          mode: { type: "string", enum: ["fixed", "unbilled"] },
          frequency: { type: "string", enum: ["weekly", "monthly", "quarterly", "yearly"] },
          interval: { type: "number", minimum: 1 },
          lineItems: { type: "array", items: { $ref: "#/components/schemas/LineItemInput" } },
          startDate: { type: "number" },
          endDate: { type: "number" },
          maxOccurrences: { type: "number", minimum: 1 },
          status: { type: "string", enum: ["active", "paused", "ended"] },
          notes: { type: "string" },
        },
      },
      RecurringSchedulePatch: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          projectId: { type: "string" },
          name: { type: "string" },
          mode: { type: "string", enum: ["fixed", "unbilled"] },
          frequency: { type: "string", enum: ["weekly", "monthly", "quarterly", "yearly"] },
          interval: { type: "number", minimum: 1 },
          lineItems: { type: "array", items: { $ref: "#/components/schemas/LineItemInput" } },
          startDate: { type: "number" },
          endDate: { type: "number" },
          maxOccurrences: { type: "number", minimum: 1 },
          status: { type: "string", enum: ["active", "paused", "ended"] },
          notes: { type: "string" },
        },
      },
      Retainer: {
        type: "object",
        properties: {
          id: { type: "string" },
          clientId: { type: "string" },
          name: { type: "string" },
          type: { type: "string", enum: ["prepaid-hours", "monthly-fee"] },
          totalHours: { type: "number" },
          amountCents: { type: "number", description: "Integer cents." },
          hourlyRate: { type: "number" },
          startDate: { type: "number" },
          endDate: { type: "number" },
          status: { type: "string", enum: ["active", "paused", "depleted", "ended"] },
          recurringScheduleId: { type: "string" },
          notes: { type: "string" },
          createdAt: { type: "number" },
          updatedAt: { type: "number" },
        },
      },
      RetainerInput: {
        type: "object",
        required: ["clientId", "name", "type", "amountCents", "startDate"],
        properties: {
          id: { type: "string" },
          clientId: { type: "string" },
          name: { type: "string" },
          type: { type: "string", enum: ["prepaid-hours", "monthly-fee"] },
          totalHours: { type: "number", minimum: 0 },
          amountCents: { type: "number", minimum: 0, description: "Integer cents." },
          hourlyRate: { type: "number", minimum: 0 },
          startDate: { type: "number" },
          endDate: { type: "number" },
          status: { type: "string", enum: ["active", "paused", "depleted", "ended"] },
          recurringScheduleId: { type: "string" },
          notes: { type: "string" },
        },
      },
      RetainerPatch: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          name: { type: "string" },
          type: { type: "string", enum: ["prepaid-hours", "monthly-fee"] },
          totalHours: { type: "number", minimum: 0 },
          amountCents: { type: "number", minimum: 0 },
          hourlyRate: { type: "number", minimum: 0 },
          startDate: { type: "number" },
          endDate: { type: "number" },
          status: { type: "string", enum: ["active", "paused", "depleted", "ended"] },
          recurringScheduleId: { type: "string" },
          notes: { type: "string" },
        },
      },
      OnboardingReadiness: {
        type: "object", required: ["intent", "ready", "readinessByIntent", "missingConfiguration", "nextSteps", "defaults", "note"],
        properties: {
          intent: { type: "string", enum: ["time_tracking", "invoicing"] }, ready: { type: "boolean" },
          readinessByIntent: { type: "object", properties: { time_tracking: { type: "boolean" }, invoicing: { type: "boolean" } } },
          missingConfiguration: { type: "array", items: { type: "object", properties: { field: { type: "string" }, reason: { type: "string" }, blocking: { type: "boolean" }, step: { type: "string" } } } },
          nextSteps: { type: "array", items: { type: "object", properties: { id: { type: "string" }, method: { type: "string" }, path: { type: "string" }, bodyTemplate: { type: "object" }, requiresInput: { type: "array", items: { type: "string" } }, requiredScope: { type: "string" } } } },
          defaults: { type: "object", properties: { currency: { type: "string" }, invoicePrefix: { type: "string" }, paymentTermsDays: { type: "number" } } }, note: { type: "string" },
        },
      },
      AgentCapabilities: {
        type: "object", required: ["workspaceApi", "extensions", "paymentExecution", "secureControls", "surfaces", "caller", "backend", "operations", "note"],
        properties: {
          workspaceApi: { const: true }, paymentExecution: { type: "boolean", description: "Caller/backend availability; each financial operation still requires independent owner authority or an explicit financial grant." }, extensions: { type: "object", additionalProperties: { type: "boolean" } }, secureControls: { type: "object", additionalProperties: { $ref: "#/components/schemas/AgentControl" } },
          surfaces: { type: "object", additionalProperties: { type: "string" } },
          caller: { type: "object", properties: { authentication: { type: "string", enum: ["oauth", "api_token"] }, scopes: { type: "array", items: { type: "string" } }, role: { type: "string" }, canWriteWorkspace: { type: "boolean" }, canManageWorkspace: { type: "boolean" } } },
          backend: { type: "object", properties: { storage: { type: "string" }, browserLocalDataAccessible: { const: false }, paymentExecution: { type: "boolean", description: "Caller/backend availability; each financial operation still requires independent owner authority or an explicit financial grant." }, extensions: { type: "object" } } },
          operations: { type: "array", items: { type: "object", properties: { operationId: { type: "string" }, method: { type: "string" }, path: { type: "string" }, summary: { type: "string" }, requiredScope: { type: "string" }, authentication: { type: "string", enum: ["workspace", "public", "session", "api_token", "session_or_api_token", "provider_signature"] }, dryRun: { type: "boolean" }, dryRunRequiredScope: { type: ["string", "null"] }, dryRunAllowedNow: { type: "boolean" }, idempotency: { type: "boolean" }, allowedNow: { type: "boolean" }, supportedByBackend: { type: "boolean" }, authorizationReason: { type: "string" } } } }, note: { type: "string" },
        },
      },
      AgentControl: { type: "object", properties: { path: { type: "string" }, reason: { type: "string" }, interaction: { type: "string", enum: ["agent_browser", "external_consent", "device_permission"] }, permission: { type: "string" }, requiresHumanConsent: { type: "boolean" }, bearerApiAvailable: { type: "boolean" }, agentCanNavigate: { const: true }, instructions: { type: "string" } } },
      SettingsPatch: settingsPatchJsonSchema,
    },
  },
} as const;
