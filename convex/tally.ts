/**
 * Convex functions for hosted mode (`TALLY_STORAGE=convex`).
 *
 * One function per CRUD operation, mirroring the StorageProvider contract.
 * EVERY function takes `userId` and scopes by it — the Convex provider
 * passes the authenticated user on every call, and the functions re-check
 * (defense in depth). Called by `ConvexStorageProvider` via string paths
 * like `"tally:clientsList"` (no codegen import needed on the Next.js side).
 *
 * Note: Convex args cannot contain `undefined` — the provider strips
 * undefined values before calling (see `convex-provider.ts`).
 */
import {
  type DataModelFromSchemaDefinition,
  type GenericDatabaseReader,
  type GenericDatabaseWriter,
} from "convex/server";
import { v, ConvexError } from "convex/values";
import { ownerQuery as queryGeneric, ownerMutation as mutationGeneric, serverQuery, serverMutation } from "./access";
import { DEFAULT_SETTINGS } from "../src/core/entities";
import { taskPatchSchema } from "../src/server/validation";
import { normalizeSettings, saveSettings, SettingsRuleError } from "../src/core/settings";
import type { Invoice } from "../src/core/entities";
import { settlePlan, type OnlinePayment } from "../src/core/dunning";
import type schema from "./schema";
import {
  allowedEntryPatch, allowedInvoicePatch, assertDeletable, assertEntryRemovable, assertNumberFree,
  assertSourcesAvailable, assertTotalsMatch, billingStateFor, BillingRuleError, entryPatchNeedsHolder,
  heldEntries, nextInvoiceNumber, refKey, sourceRefs, type EntryKind, type SourceRef,
} from "../src/core/billing-rules";

/** Normalize persisted settings the same way the Dexie provider does. */
function normalize(data: unknown) {
  return normalizeSettings(
    (data && typeof data === "object" ? data : { ...DEFAULT_SETTINGS }) as never,
  );
}

/**
 * Minimal structural view of the Convex function context. We don't run
 * Convex codegen in this repo (functions deploy from `convex/` as-is), so
 * instead of generated types we declare just the db surface this file uses.
 */
/**
 * Real Convex function-context types (no codegen in this repo).
 * `any` DataModel keeps the functions deployable as-is; per-function arg
 * validators (v.string() etc.) still enforce shapes at runtime.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ReadCtx = { db: GenericDatabaseReader<any> };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WriteCtx = { db: GenericDatabaseWriter<any> };

function needUser(userId: string): string {
  if (!userId) throw new Error("userId is required");
  return userId;
}

/** Every table `docById` serves has this index; naming its fields lets both be used. */
type RecordsById = {
  [table: string]: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    document: any;
    fieldPaths: string;
    indexes: { by_user_id: ["userId", "id", "_creationTime"] };
    searchIndexes: Record<never, never>;
    vectorIndexes: Record<never, never>;
  };
};

type FinancialTables = Pick<DataModelFromSchemaDefinition<typeof schema>, "financialRecords">;

/**
 * One record by its own id. Both fields go in the index range: a `.filter()`
 * would read, and be charged for, everything the owner has.
 */
async function docById(ctx: ReadCtx, table: string, userId: string, id: string) {
  return await (ctx.db as GenericDatabaseReader<RecordsById>)
    .query(table)
    .withIndex("by_user_id", (q) => q.eq("userId", userId).eq("id", id))
    .unique();
}

async function removeDoc(ctx: WriteCtx, table: string, userId: string, id: string) {
  const doc = await docById(ctx, table, userId, id);
  if (doc) await ctx.db.delete(doc._id);
  return { removed: Boolean(doc) };
}

async function patchDoc(
  ctx: WriteCtx,
  table: string,
  userId: string,
  id: string,
  patch: Record<string, unknown>,
) {
  const doc = await docById(ctx, table, userId, id);
  if (!doc) throw new Error(`${table}/${id} not found`);
  const clean: Record<string, unknown> = { updatedAt: Date.now() };
  for (const [k, val] of Object.entries(patch)) {
    if (k === "id" || k === "_id" || k === "userId" || (table === "invoices" && k === "manualPaymentAssertion")) continue;
    clean[k] = val;
  }
  await ctx.db.patch(doc._id, clean);
  return { updated: true };
}

// ---------------------------------------------------------------------------
// billing locks — a Convex mutation is one serializable transaction, so a
// check here and the write after it cannot be separated by another request.
// ---------------------------------------------------------------------------

const entryTable = (kind: EntryKind) => (kind === "task" ? "tasks" : "expenses");

/** Refuse with a code the API transport understands (see src/lib/db/convex-client.ts). */
function enforce<T>(rule: () => T): T {
  try {
    return rule();
  } catch (error) {
    if (!(error instanceof BillingRuleError)) throw error;
    throw new ConvexError({ code: error.status === 400 ? "BAD_REQUEST" : "CONFLICT", message: error.message });
  }
}

async function ownInvoices(ctx: ReadCtx, userId: string): Promise<Invoice[]> {
  return (await ctx.db.query("invoices").withIndex("by_user", (q) => q.eq("userId", userId)).collect()) as never;
}

async function entriesFor(ctx: ReadCtx, userId: string, refs: SourceRef[]) {
  const entries = new Map();
  for (const ref of refs) {
    const doc = await docById(ctx, entryTable(ref.kind), userId, ref.id);
    if (doc) entries.set(refKey(ref), doc);
  }
  return entries;
}

/** Point entries at `invoice`; `isBilled` follows its status. */
async function claimEntries(ctx: WriteCtx, userId: string, refs: SourceRef[], invoice: Pick<Invoice, "id" | "status">) {
  for (const doc of (await entriesFor(ctx, userId, refs)).values()) {
    await ctx.db.patch(doc._id, {
      isBilled: invoice.status !== "draft", invoiceId: invoice.id, updatedAt: Date.now() });
  }
}

/** Free entries that `invoiceId` no longer lists, or hand them to another invoice that does. */
async function releaseEntries(ctx: WriteCtx, userId: string, invoiceId: string, stillListed: unknown, invoices: Invoice[]) {
  const keep = new Set(sourceRefs(stillListed).map(refKey));
  const held = heldEntries(invoices, invoiceId);
  for (const kind of ["task", "expense"] as const) {
    const docs = await ctx.db.query(entryTable(kind)).withIndex("by_user", (q) => q.eq("userId", userId)).collect();
    for (const doc of docs) {
      const key = refKey({ kind, id: doc.id });
      // Patching a field to undefined removes it from the document.
      if (doc.invoiceId === invoiceId && !keep.has(key))
        await ctx.db.patch(doc._id, { ...billingStateFor(held.get(key)), updatedAt: Date.now() });
    }
  }
}

async function holderOf(ctx: ReadCtx, userId: string, kind: EntryKind, id: string) {
  return heldEntries(await ownInvoices(ctx, userId)).get(refKey({ kind, id }));
}

/** Apply the entry rules to a patch; `current` is undefined for a new entry. */
async function checkedEntry<P extends object>(ctx: ReadCtx, userId: string, kind: EntryKind, id: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  current: any, patch: P): Promise<P> {
  if (current && !entryPatchNeedsHolder(current, patch)) return patch;
  const holder = await holderOf(ctx, userId, kind, id);
  return enforce(() => allowedEntryPatch(kind, current, patch, holder));
}

async function removeEntry(ctx: WriteCtx, userId: string, kind: EntryKind, id: string) {
  const doc = await docById(ctx, entryTable(kind), userId, id);
  if (doc) {
    const holder = await holderOf(ctx, userId, kind, id);
    enforce(() => assertEntryRemovable(kind, doc as never, holder));
  }
  return removeDoc(ctx, entryTable(kind), userId, id);
}

// ---------------------------------------------------------------------------
// clients
// ---------------------------------------------------------------------------

export const clientsList = queryGeneric({
  args: { userId: v.string(), includeArchived: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const docs = await ctx.db
      .query("clients")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    const filtered = args.includeArchived ? docs : docs.filter((d) => !d.archived);
    return filtered.sort((a, b) => a.name.localeCompare(b.name));
  },
});

export const clientsGet = queryGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => docById(ctx, "clients", needUser(args.userId), args.id),
});

export const clientsCreate = mutationGeneric({
  args: {
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    userId: v.string(),
    id: v.string(),
    name: v.string(),
    email: v.optional(v.string()),
    address: v.optional(v.string()),
    defaultRate: v.optional(v.number()),
    notes: v.optional(v.string()),
    archived: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const now = Date.now();
    const doc = {
      id: args.id,
      userId,
      name: args.name,
      ...(args.email !== undefined ? { email: args.email } : {}),
      ...(args.address !== undefined ? { address: args.address } : {}),
      ...(args.defaultRate !== undefined ? { defaultRate: args.defaultRate } : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      archived: args.archived ?? false,
      createdAt: args.createdAt ?? now,
      updatedAt: args.updatedAt ?? now,
    };
    if (await docById(ctx, "clients", userId, doc.id)) {
      throw new ConvexError({ code: "CONFLICT", message: "Record already exists" });
    }
    await ctx.db.insert("clients", doc);
    return doc;
  },
});

export const clientsUpdate = mutationGeneric({
  args: { userId: v.string(), id: v.string(), patch: v.any() },
  handler: async (ctx, args) =>
    patchDoc(ctx, "clients", needUser(args.userId), args.id, args.patch),
});

export const clientsRemove = mutationGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => removeDoc(ctx, "clients", needUser(args.userId), args.id),
});

// ---------------------------------------------------------------------------
// projects
// ---------------------------------------------------------------------------

export const projectsList = queryGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) =>
    ctx.db
      .query("projects")
      .withIndex("by_user", (q) => q.eq("userId", needUser(args.userId)))
      .collect(),
});

export const projectsListByClient = queryGeneric({
  args: { userId: v.string(), clientId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    return ctx.db
      .query("projects")
      .withIndex("by_user_client", (q) => q.eq("userId", userId).eq("clientId", args.clientId))
      .collect();
  },
});

export const projectsGet = queryGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => docById(ctx, "projects", needUser(args.userId), args.id),
});

export const projectsCreate = mutationGeneric({
  args: {
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    userId: v.string(),
    id: v.string(),
    clientId: v.string(),
    name: v.string(),
    rateOverride: v.optional(v.number()),
    archived: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const now = Date.now();
    const doc = {
      id: args.id,
      userId,
      clientId: args.clientId,
      name: args.name,
      ...(args.rateOverride !== undefined ? { rateOverride: args.rateOverride } : {}),
      archived: args.archived ?? false,
      createdAt: args.createdAt ?? now,
      updatedAt: args.updatedAt ?? now,
    };
    if (await docById(ctx, "projects", userId, doc.id)) {
      throw new ConvexError({ code: "CONFLICT", message: "Record already exists" });
    }
    await ctx.db.insert("projects", doc);
    return doc;
  },
});

export const projectsUpdate = mutationGeneric({
  args: { userId: v.string(), id: v.string(), patch: v.any() },
  handler: async (ctx, args) =>
    patchDoc(ctx, "projects", needUser(args.userId), args.id, args.patch),
});

export const projectsRemove = mutationGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => removeDoc(ctx, "projects", needUser(args.userId), args.id),
});

// ---------------------------------------------------------------------------
// tasks
// ---------------------------------------------------------------------------

export const tasksList = queryGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query("tasks")
      .withIndex("by_user", (q) => q.eq("userId", needUser(args.userId)))
      .collect();
    return docs.sort((a, b) => b.startAt - a.startAt);
  },
});

export const tasksGet = queryGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => docById(ctx, "tasks", needUser(args.userId), args.id),
});

export const tasksListByProject = queryGeneric({
  args: { userId: v.string(), projectId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    return ctx.db
      .query("tasks")
      .withIndex("by_user_project", (q) => q.eq("userId", userId).eq("projectId", args.projectId))
      .collect();
  },
});

export const tasksListUnbilled = queryGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query("tasks")
      .withIndex("by_user", (q) => q.eq("userId", needUser(args.userId)))
      .collect();
    return docs.filter((d) => !d.isBilled);
  },
});

export const tasksCreate = mutationGeneric({
  args: {
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    userId: v.string(),
    id: v.string(),
    projectId: v.string(),
    name: v.string(),
    startAt: v.number(),
    endAt: v.number(),
    durationMinutes: v.number(),
    notes: v.optional(v.string()),
    tags: v.array(v.string()),
    isBilled: v.optional(v.boolean()),
    invoiceId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const now = Date.now();
    const doc = {
      id: args.id,
      userId,
      projectId: args.projectId,
      name: args.name,
      startAt: args.startAt,
      endAt: args.endAt,
      durationMinutes: args.durationMinutes,
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      tags: args.tags,
      isBilled: args.isBilled ?? false,
      ...(args.invoiceId !== undefined ? { invoiceId: args.invoiceId } : {}),
      createdAt: args.createdAt ?? now,
      updatedAt: args.updatedAt ?? now,
    };
    if (await docById(ctx, "tasks", userId, doc.id)) {
      throw new ConvexError({ code: "CONFLICT", message: "Record already exists" });
    }
    if (args.isBilled || args.invoiceId !== undefined)
      await checkedEntry(ctx, userId, "task", doc.id, undefined, { isBilled: args.isBilled, invoiceId: args.invoiceId });
    await ctx.db.insert("tasks", doc);
    return doc;
  },
});

export const tasksUpdate = mutationGeneric({
  args: { userId: v.string(), id: v.string(), patch: v.any() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const patch = taskPatchSchema.parse(args.patch);
    const current = await docById(ctx, "tasks", userId, args.id);
    if (!current) throw new Error("Task not found");
    if (patch.startAt !== undefined || patch.endAt !== undefined) {
      patch.durationMinutes = Math.max(0, Math.round(((patch.endAt ?? current.endAt) - (patch.startAt ?? current.startAt)) / 60_000));
    }
    return patchDoc(ctx, "tasks", userId, args.id, await checkedEntry(ctx, userId, "task", args.id, current, patch));
  },
});

export const tasksRemove = mutationGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => removeEntry(ctx, needUser(args.userId), "task", args.id),
});

// ---------------------------------------------------------------------------
// expenses
// ---------------------------------------------------------------------------

export const expensesList = queryGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query("expenses")
      .withIndex("by_user", (q) => q.eq("userId", needUser(args.userId)))
      .collect();
    return docs.sort((a, b) => b.date - a.date);
  },
});

export const expensesGet = queryGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => docById(ctx, "expenses", needUser(args.userId), args.id),
});

export const expensesCreate = mutationGeneric({
  args: {
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    userId: v.string(),
    id: v.string(),
    clientId: v.optional(v.string()),
    projectId: v.optional(v.string()),
    date: v.number(),
    amount: v.number(),
    category: v.string(),
    note: v.optional(v.string()),
    receiptB64: v.optional(v.string()),
    receiptKey: v.optional(v.string()),
    isBilled: v.optional(v.boolean()),
    invoiceId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const now = Date.now();
    const doc = {
      id: args.id,
      userId,
      ...(args.clientId !== undefined ? { clientId: args.clientId } : {}),
      ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
      date: args.date,
      amount: args.amount,
      category: args.category,
      ...(args.note !== undefined ? { note: args.note } : {}),
      ...(args.receiptB64 !== undefined ? { receiptB64: args.receiptB64 } : {}),
      ...(args.receiptKey !== undefined ? { receiptKey: args.receiptKey } : {}),
      isBilled: args.isBilled ?? false,
      ...(args.invoiceId !== undefined ? { invoiceId: args.invoiceId } : {}),
      createdAt: args.createdAt ?? now,
      updatedAt: args.updatedAt ?? now,
    };
    if (await docById(ctx, "expenses", userId, doc.id)) {
      throw new ConvexError({ code: "CONFLICT", message: "Record already exists" });
    }
    if (args.isBilled || args.invoiceId !== undefined)
      await checkedEntry(ctx, userId, "expense", doc.id, undefined, { isBilled: args.isBilled, invoiceId: args.invoiceId });
    await ctx.db.insert("expenses", doc);
    return doc;
  },
});

export const expensesUpdate = mutationGeneric({
  args: { userId: v.string(), id: v.string(), patch: v.any() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const current = await docById(ctx, "expenses", userId, args.id);
    if (!current) throw new Error(`expenses/${args.id} not found`);
    return patchDoc(ctx, "expenses", userId, args.id, await checkedEntry(ctx, userId, "expense", args.id, current, args.patch));
  },
});

export const expensesRemove = mutationGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => removeEntry(ctx, needUser(args.userId), "expense", args.id),
});

// ---------------------------------------------------------------------------
// invoices
// ---------------------------------------------------------------------------

export const invoicesList = queryGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query("invoices")
      .withIndex("by_user", (q) => q.eq("userId", needUser(args.userId)))
      .collect();
    return docs.sort((a, b) => b.issueDate - a.issueDate);
  },
});

export const invoicesGet = queryGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => docById(ctx, "invoices", needUser(args.userId), args.id),
});

export const invoicesGetByPublicToken = queryGeneric({
  args: { userId: v.string(), token: v.string() },
  handler: async (ctx, args) => {
    if (!args.token) return null;
    const userId = needUser(args.userId);
    return await ctx.db
      .query("invoices")
      .withIndex("by_user_publicToken", (q) => q.eq("userId", userId).eq("publicToken", args.token))
      .unique();
  },
});

export const invoicesCreate = mutationGeneric({
  args: {
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    userId: v.string(),
    id: v.string(),
    clientId: v.string(),
    /** Absent = take the next free number, in this same transaction. */
    invoiceNumber: v.optional(v.string()),
    issueDate: v.number(),
    dueDate: v.number(),
    status: v.string(),
    lineItems: v.any(),
    subtotal: v.number(),
    total: v.number(),
    notes: v.optional(v.string()),
    publicToken: v.optional(v.string()),
    cloudLinkEnabled: v.optional(v.boolean()),
    currency: v.optional(v.string()),
    taxRegion: v.optional(v.string()),
    sellerTaxId: v.optional(v.string()),
    sellerTaxIdLabel: v.optional(v.string()),
    buyerTaxId: v.optional(v.string()),
    sellerEmailVisible: v.optional(v.boolean()),
    buyerEmailVisible: v.optional(v.boolean()),
    serviceStart: v.optional(v.number()),
    serviceEnd: v.optional(v.number()),
    invoiceType: v.optional(v.string()),
    paymentMethod: v.optional(v.string()),
    paymentUrl: v.optional(v.string()),
    bankAccount: v.optional(v.string()),
    swiftBic: v.optional(v.string()),
    qrEnabled: v.optional(v.boolean()),
    qrPayload: v.optional(v.string()),
    qrDescription: v.optional(v.string()),
    amountInWords: v.optional(v.boolean()),
    template: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const now = Date.now();
    const invoices = await ownInvoices(ctx, userId);
    const invoiceNumber = args.invoiceNumber || (await takeInvoiceNumber(ctx, userId, invoices));
    const doc = {
      id: args.id,
      userId,
      clientId: args.clientId,
      invoiceNumber,
      issueDate: args.issueDate,
      dueDate: args.dueDate,
      status: args.status,
      lineItems: args.lineItems,
      subtotal: args.subtotal,
      total: args.total,
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      ...(args.publicToken !== undefined ? { publicToken: args.publicToken } : {}),
      ...(args.cloudLinkEnabled !== undefined ? { cloudLinkEnabled: args.cloudLinkEnabled } : {}),
      ...(args.currency !== undefined ? { currency: args.currency } : {}),
      ...(args.taxRegion !== undefined ? { taxRegion: args.taxRegion } : {}),
      ...(args.sellerTaxId !== undefined ? { sellerTaxId: args.sellerTaxId } : {}),
      ...(args.sellerTaxIdLabel !== undefined ? { sellerTaxIdLabel: args.sellerTaxIdLabel } : {}),
      ...(args.buyerTaxId !== undefined ? { buyerTaxId: args.buyerTaxId } : {}),
      ...(args.sellerEmailVisible !== undefined ? { sellerEmailVisible: args.sellerEmailVisible } : {}),
      ...(args.buyerEmailVisible !== undefined ? { buyerEmailVisible: args.buyerEmailVisible } : {}),
      ...(args.serviceStart !== undefined ? { serviceStart: args.serviceStart } : {}),
      ...(args.serviceEnd !== undefined ? { serviceEnd: args.serviceEnd } : {}),
      ...(args.invoiceType !== undefined ? { invoiceType: args.invoiceType } : {}),
      ...(args.paymentMethod !== undefined ? { paymentMethod: args.paymentMethod } : {}),
      ...(args.paymentUrl !== undefined ? { paymentUrl: args.paymentUrl } : {}),
      ...(args.bankAccount !== undefined ? { bankAccount: args.bankAccount } : {}),
      ...(args.swiftBic !== undefined ? { swiftBic: args.swiftBic } : {}),
      ...(args.qrEnabled !== undefined ? { qrEnabled: args.qrEnabled } : {}),
      ...(args.qrPayload !== undefined ? { qrPayload: args.qrPayload } : {}),
      ...(args.qrDescription !== undefined ? { qrDescription: args.qrDescription } : {}),
      ...(args.amountInWords !== undefined ? { amountInWords: args.amountInWords } : {}),
      ...(args.template !== undefined ? { template: args.template } : {}),
      createdAt: args.createdAt ?? now,
      updatedAt: args.updatedAt ?? now,
    };
    if (await docById(ctx, "invoices", userId, doc.id)) {
      throw new ConvexError({ code: "CONFLICT", message: "Record already exists" });
    }
    const refs = sourceRefs(args.lineItems);
    const entries = await entriesFor(ctx, userId, refs);
    enforce(() => {
      if (args.status !== "draft") throw new BillingRuleError("Invoices are always created as drafts", 400);
      assertTotalsMatch(args.lineItems, args);
      assertNumberFree(invoices, invoiceNumber);
      assertSourcesAvailable(refs, args.id, invoices, entries);
    });
    await ctx.db.insert("invoices", doc);
    await claimEntries(ctx, userId, refs, { id: args.id, status: "draft" });
    return doc;
  },
});

export const invoicesUpdate = mutationGeneric({
  args: { userId: v.string(), id: v.string(), patch: v.any() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const current = (await docById(ctx, "invoices", userId, args.id)) as Invoice | null;
    if (!current) throw new Error(`invoices/${args.id} not found`);
    const patch = enforce(() => allowedInvoicePatch(current, args.patch));
    if (Object.keys(patch).length === 0) return { updated: true };
    const invoices = patch.lineItems || patch.invoiceNumber !== undefined ? await ownInvoices(ctx, userId) : [];
    const before = new Set(sourceRefs(current.lineItems).map(refKey));
    const refs = sourceRefs(patch.lineItems);
    const added = refs.filter((ref) => !before.has(refKey(ref)));
    const entries = await entriesFor(ctx, userId, added);
    enforce(() => {
      if (patch.invoiceNumber !== undefined && patch.invoiceNumber.trim() !== current.invoiceNumber.trim())
        assertNumberFree(invoices, patch.invoiceNumber, current.id);
      assertSourcesAvailable(refs, current.id, [], new Map()); // each entry once
      assertSourcesAvailable(added, current.id, invoices, entries);
    });
    await patchDoc(ctx, "invoices", userId, args.id, patch);
    if (patch.lineItems) {
      await releaseEntries(ctx, userId, current.id, patch.lineItems, invoices);
      await claimEntries(ctx, userId, added, current);
    }
    return { updated: true };
  },
});

/** Online payments for an invoice, from the records the payment mutations write. */
async function onlinePayment(ctx: ReadCtx, userId: string, invoiceId: string): Promise<OnlinePayment> {
  // Reading these index ranges is what makes this safe: Convex retries a run if
  // a payment or checkout for this invoice is recorded at the same moment.
  const records = (kind: string) => (ctx.db as GenericDatabaseReader<FinancialTables>).query("financialRecords")
    .withIndex("by_invoice_kind", (q) => q.eq("userId", userId).eq("workspaceId", userId).eq("invoiceId", invoiceId).eq("kind", kind));
  if ((await records("payment").first()) || (await records("manual").first())) return "recorded";
  const attempts = await records("attempt").order("desc").take(200);
  return attempts.length === 200 || attempts.some((a) => a.state !== "failed") ? "in_progress" : "none";
}

const overdueArgs = { userId: v.string(), id: v.string(), now: v.number(), firstRunAt: v.number() };

async function settleOverdue(ctx: ReadCtx, args: { userId: string; id: string; now: number; firstRunAt: number }) {
  const userId = needUser(args.userId);
  const doc = await docById(ctx, "invoices", userId, args.id);
  if (!doc) return null;
  const stored = await ctx.db.query("settings").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
  // A signed-in browser can call this too, so it may not name a later date and charge early.
  const now = Math.min(args.now, Date.now());
  const { plan, patch } = settlePlan(doc as Invoice, normalize(stored?.data), {
    now, firstRunAt: args.firstRunAt, payment: await onlinePayment(ctx, userId, args.id) });
  return { doc, plan, patch };
}

/** What a reminder run would do to one invoice. Changes nothing. */
export const overduePreview = queryGeneric({
  args: overdueArgs,
  handler: async (ctx, args) => {
    const result = await settleOverdue(ctx, args);
    return result && { plan: result.plan, invoice: { ...result.doc, ...result.patch }, changes: Object.keys(result.patch).length > 0 };
  },
});

/** Plan again inside the transaction and store it. The only writer of reminder history and late fees. */
export const overdueSettle = mutationGeneric({
  args: overdueArgs,
  handler: async (ctx, args) => {
    const result = await settleOverdue(ctx, args);
    if (result && Object.keys(result.patch).length > 0) await ctx.db.patch(result.doc._id, result.patch);
    return result && { plan: result.plan, invoice: { ...result.doc, ...result.patch } };
  },
});

export const invoicesRemove = mutationGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const invoice = (await docById(ctx, "invoices", userId, args.id)) as Invoice | null;
    if (!invoice) return { removed: false };
    enforce(() => assertDeletable(invoice));
    await releaseEntries(ctx, userId, invoice.id, [], await ownInvoices(ctx, userId));
    return removeDoc(ctx, "invoices", userId, args.id);
  },
});

// ---------------------------------------------------------------------------
// settings (one doc per user; read-or-initialize + deep-merge patch)
// ---------------------------------------------------------------------------

export const settingsRead = queryGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const doc = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", needUser(args.userId)))
      .unique();
    return doc ? normalize(doc.data) : null;
  },
});

export const settingsGet = mutationGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const existing = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (existing) {
      const merged = normalize(existing.data);
      if (JSON.stringify(merged) !== JSON.stringify(normalize(existing.data))) {
        await ctx.db.patch(existing._id, { data: merged });
      }
      return merged;
    }
    const fresh = { ...DEFAULT_SETTINGS };
    await ctx.db.insert("settings", { userId, data: fresh });
    return fresh;
  },
});

export const settingsUpdate = mutationGeneric({
  args: { userId: v.string(), patch: v.any() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const existing = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    const current = existing ? normalize(existing.data) : { ...DEFAULT_SETTINGS };
    let next;
    try { next = await saveSettings(current, args.patch ?? {}); }
    catch (error) {
      if (!(error instanceof SettingsRuleError)) throw error;
      throw new ConvexError({ code: error.status === 409 ? "CONFLICT" : "BAD_REQUEST", message: error.message });
    }
    if (existing) await ctx.db.patch(existing._id, { data: next });
    else await ctx.db.insert("settings", { userId, data: next });
    return next;
  },
});

// ---------------------------------------------------------------------------
// recurring schedules
// ---------------------------------------------------------------------------

export const recurringList = queryGeneric({
  args: { userId: v.string(), status: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query("recurringSchedules")
      .withIndex("by_user", (q) => q.eq("userId", needUser(args.userId)))
      .collect();
    const filtered = args.status ? docs.filter((d) => d.status === args.status) : docs;
    return filtered.sort((a, b) => a.nextRunAt - b.nextRunAt);
  },
});

export const recurringListByClient = queryGeneric({
  args: { userId: v.string(), clientId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const docs = await ctx.db
      .query("recurringSchedules")
      .withIndex("by_user_client", (q) => q.eq("userId", userId).eq("clientId", args.clientId))
      .collect();
    return docs.sort((a, b) => a.nextRunAt - b.nextRunAt);
  },
});

export const recurringGet = queryGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) =>
    docById(ctx, "recurringSchedules", needUser(args.userId), args.id),
});

export const recurringCreate = mutationGeneric({
  args: {
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    userId: v.string(),
    id: v.string(),
    clientId: v.string(),
    projectId: v.optional(v.string()),
    name: v.string(),
    mode: v.string(),
    frequency: v.string(),
    interval: v.number(),
    lineItems: v.any(),
    startDate: v.number(),
    nextRunAt: v.optional(v.number()),
    lastRunAt: v.optional(v.number()),
    occurrences: v.optional(v.number()),
    endDate: v.optional(v.number()),
    maxOccurrences: v.optional(v.number()),
    status: v.optional(v.string()),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const now = Date.now();
    const doc = {
      id: args.id,
      userId,
      clientId: args.clientId,
      ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
      name: args.name,
      mode: args.mode,
      frequency: args.frequency,
      interval: args.interval,
      lineItems: args.lineItems,
      startDate: args.startDate,
      ...(args.endDate !== undefined ? { endDate: args.endDate } : {}),
      ...(args.maxOccurrences !== undefined ? { maxOccurrences: args.maxOccurrences } : {}),
      nextRunAt: args.nextRunAt ?? args.startDate,
      ...(args.lastRunAt !== undefined ? { lastRunAt: args.lastRunAt } : {}),
      occurrences: args.occurrences ?? 0,
      status: args.status ?? "active",
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      createdAt: args.createdAt ?? now,
      updatedAt: args.updatedAt ?? now,
    };
    if (await docById(ctx, "recurringSchedules", userId, doc.id)) {
      throw new ConvexError({ code: "CONFLICT", message: "Record already exists" });
    }
    await ctx.db.insert("recurringSchedules", doc);
    return doc;
  },
});

export const recurringUpdate = mutationGeneric({
  args: { userId: v.string(), id: v.string(), patch: v.any() },
  handler: async (ctx, args) =>
    patchDoc(ctx, "recurringSchedules", needUser(args.userId), args.id, args.patch),
});

export const recurringRemove = mutationGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) =>
    removeDoc(ctx, "recurringSchedules", needUser(args.userId), args.id),
});

// ---------------------------------------------------------------------------
// retainers
// ---------------------------------------------------------------------------

export const retainersList = queryGeneric({
  args: { userId: v.string(), status: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query("retainers")
      .withIndex("by_user", (q) => q.eq("userId", needUser(args.userId)))
      .collect();
    const filtered = args.status ? docs.filter((d) => d.status === args.status) : docs;
    return filtered.sort((a, b) => b.startDate - a.startDate);
  },
});

export const retainersListByClient = queryGeneric({
  args: { userId: v.string(), clientId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const docs = await ctx.db
      .query("retainers")
      .withIndex("by_user_client", (q) => q.eq("userId", userId).eq("clientId", args.clientId))
      .collect();
    return docs.sort((a, b) => b.startDate - a.startDate);
  },
});

export const retainersGet = queryGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => docById(ctx, "retainers", needUser(args.userId), args.id),
});

export const retainersCreate = mutationGeneric({
  args: {
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    userId: v.string(),
    id: v.string(),
    clientId: v.string(),
    name: v.string(),
    type: v.string(),
    totalHours: v.optional(v.number()),
    amountCents: v.number(),
    hourlyRate: v.optional(v.number()),
    startDate: v.number(),
    endDate: v.optional(v.number()),
    status: v.optional(v.string()),
    recurringScheduleId: v.optional(v.string()),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const now = Date.now();
    const doc = {
      id: args.id,
      userId,
      clientId: args.clientId,
      name: args.name,
      type: args.type,
      ...(args.totalHours !== undefined ? { totalHours: args.totalHours } : {}),
      amountCents: args.amountCents,
      ...(args.hourlyRate !== undefined ? { hourlyRate: args.hourlyRate } : {}),
      startDate: args.startDate,
      ...(args.endDate !== undefined ? { endDate: args.endDate } : {}),
      status: args.status ?? "active",
      ...(args.recurringScheduleId !== undefined
        ? { recurringScheduleId: args.recurringScheduleId }
        : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      createdAt: args.createdAt ?? now,
      updatedAt: args.updatedAt ?? now,
    };
    if (await docById(ctx, "retainers", userId, doc.id)) {
      throw new ConvexError({ code: "CONFLICT", message: "Record already exists" });
    }
    await ctx.db.insert("retainers", doc);
    return doc;
  },
});

export const retainersUpdate = mutationGeneric({
  args: { userId: v.string(), id: v.string(), patch: v.any() },
  handler: async (ctx, args) =>
    patchDoc(ctx, "retainers", needUser(args.userId), args.id, args.patch),
});

export const retainersRemove = mutationGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => removeDoc(ctx, "retainers", needUser(args.userId), args.id),
});

// ---------------------------------------------------------------------------
// transactional workflows (Convex mutations are atomic)
// ---------------------------------------------------------------------------

/** Reserve the next number none of `invoices` uses. Rolled back with the mutation if it is refused. */
async function takeInvoiceNumber(ctx: WriteCtx, userId: string, invoices: Invoice[]): Promise<string> {
  const existing = await ctx.db
    .query("settings")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  const current = existing ? normalize(existing.data) : { ...DEFAULT_SETTINGS };
  const { invoiceNumber, settings } = nextInvoiceNumber(current, invoices);
  if (existing) await ctx.db.patch(existing._id, { data: settings });
  else await ctx.db.insert("settings", { userId, data: settings });
  return invoiceNumber;
}

export const assignInvoiceNumber = mutationGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    return takeInvoiceNumber(ctx, userId, await ownInvoices(ctx, userId));
  },
});

export const markInvoiceSent = mutationGeneric({
  args: { userId: v.string(), invoiceId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const invoice = await docById(ctx, "invoices", userId, args.invoiceId);
    if (!invoice) throw new Error(`invoices/${args.invoiceId} not found`);
    // A repeated send must not move updatedAt: online collection uses it as
    // the invoice revision.
    if (invoice.status === "sent") return { sent: true };
    const refs = sourceRefs(invoice.lineItems);
    const invoices = refs.length > 0 ? await ownInvoices(ctx, userId) : [];
    const entries = await entriesFor(ctx, userId, refs);
    enforce(() => {
      if (invoice.status === "paid") throw new BillingRuleError("Invoice is already paid — it cannot go back to sent");
      assertSourcesAvailable(refs, invoice.id, invoices, entries);
    });
    await ctx.db.patch(invoice._id, { status: "sent", updatedAt: Date.now() });
    await claimEntries(ctx, userId, refs, { id: invoice.id, status: "sent" });
    return { sent: true };
  },
});

export const markInvoicePaid = mutationGeneric({
  args: { userId: v.string(), invoiceId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const invoice = await docById(ctx, "invoices", userId, args.invoiceId);
    if (!invoice) throw new Error(`invoices/${args.invoiceId} not found`);
    if (invoice.status === "draft") {
      throw new ConvexError({ code: "CONFLICT", message: "Invoice must be sent before it can be marked paid" });
    }
    if(invoice.status!=="paid") {
      const now=Date.now();
      await ctx.db.patch(invoice._id, {status:"paid",updatedAt:now,...(!invoice.manualPaymentAssertion?{manualPaymentAssertion:{source:"manual" as const,recordedAt:now,actorId:userId,total:invoice.total,currency:invoice.currency??"USD"}}:{})});
    }
    return { paid: true };
  },
});

// ---------------------------------------------------------------------------
// share links + timesheet approvals (hosted only)
// ---------------------------------------------------------------------------

export const shareCreate = mutationGeneric({
  args: {
    userId: v.string(),
    id: v.string(),
    type: v.string(),
    target: v.any(),
    expiresAt: v.number(),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const now = Date.now();
    const doc = {
      id: args.id,
      userId,
      type: args.type,
      target: args.target,
      expiresAt: args.expiresAt,
      createdAt: now,
      updatedAt: now,
    };
    await ctx.db.insert("shareLinks", doc);
    return doc;
  },
});

export const shareList = queryGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query("shareLinks")
      .withIndex("by_user", (q) => q.eq("userId", needUser(args.userId)))
      .collect();
    return docs.sort((a, b) => b.createdAt - a.createdAt);
  },
});

/**
 * Capability lookup for public share-token resolution. No userId: runs only
 * after HMAC signature verification; the signed token is the authorization.
 */
export const shareGetById = serverQuery({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    const doc = await ctx.db.query("shareLinks").withIndex("by_link_id", (q) => q.eq("id", args.id)).unique();
    return doc;
  },
});

export const shareRevoke = mutationGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    // This index is not scoped by owner, so check the owner here.
    const doc = (await ctx.db.query("shareLinks").withIndex("by_link_id", (q) => q.eq("id", args.id)).collect())
      .find((link) => link.userId === userId);
    if (!doc) throw new Error(`shareLinks/${args.id} not found`);
    await ctx.db.patch(doc._id, { revokedAt: Date.now(), updatedAt: Date.now() });
    return { revoked: true };
  },
});

export const approvalRecord = mutationGeneric({
  args: {
    userId: v.string(),
    id: v.string(),
    shareLinkId: v.string(),
    clientId: v.string(),
    weekStartMs: v.number(),
    approverName: v.optional(v.string()),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    // Convex mutations run transactionally: re-checking here makes the
    // one-approval-per-(link, week) rule race-safe.
    const existing = await ctx.db
      .query("timesheetApprovals")
      .withIndex("by_user_link", (q) => q.eq("userId", userId).eq("shareLinkId", args.shareLinkId))
      .filter((q) => q.eq(q.field("weekStartMs"), args.weekStartMs))
      .first();
    if (existing) return existing;
    const doc = {
      id: args.id,
      userId,
      shareLinkId: args.shareLinkId,
      clientId: args.clientId,
      weekStartMs: args.weekStartMs,
      approvedAt: Date.now(),
      ...(args.approverName !== undefined ? { approverName: args.approverName } : {}),
      ...(args.note !== undefined ? { note: args.note } : {}),
    };
    await ctx.db.insert("timesheetApprovals", doc);
    return doc;
  },
});

export const approvalsListByLink = queryGeneric({
  args: { userId: v.string(), shareLinkId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    return ctx.db
      .query("timesheetApprovals")
      .withIndex("by_user_link", (q) => q.eq("userId", userId).eq("shareLinkId", args.shareLinkId))
      .collect();
  },
});

// ---------------------------------------------------------------------------
// personal API tokens (Settings → Connect)
// ---------------------------------------------------------------------------

/** Shape the Next.js side expects back (mirrors ApiTokenRecord). */
function toApiToken(doc: {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt?: number;
}) {
  return {
    id: doc.id,
    userId: doc.userId,
    name: doc.name,
    prefix: doc.prefix,
    createdAt: doc.createdAt,
    lastUsedAt: doc.lastUsedAt ?? null,
  };
}

export const apiTokensList = queryGeneric({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const docs = await ctx.db
      .query("apiTokens")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    docs.sort((a, b) => b.createdAt - a.createdAt);
    return docs.map(toApiToken);
  },
});

export const apiTokensCreate = mutationGeneric({
  args: {
    userId: v.string(),
    id: v.string(),
    name: v.string(),
    tokenHash: v.string(),
    prefix: v.string(),
    createdAt: v.number(),
  },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const doc = {
      id: args.id,
      userId,
      name: args.name,
      tokenHash: args.tokenHash,
      prefix: args.prefix,
      createdAt: args.createdAt,
    };
    await ctx.db.insert("apiTokens", doc);
    return toApiToken(doc);
  },
});

export const apiTokensRevoke = mutationGeneric({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, args) => {
    const userId = needUser(args.userId);
    const doc = await ctx.db
      .query("apiTokens")
      .withIndex("by_user_id", (q) => q.eq("userId", userId).eq("id", args.id))
      .unique();
    if (!doc) return { revoked: false };
    await ctx.db.delete(doc._id);
    return { revoked: true };
  },
});

export const apiTokensFindByHash = serverQuery({
  args: { tokenHash: v.string() },
  handler: async (ctx, args) => {
    // No userId here: the hash IS the credential. by_hash is unique.
    const doc = await ctx.db
      .query("apiTokens")
      .withIndex("by_hash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (!doc) return null;
    return { ...toApiToken(doc), tokenHash: doc.tokenHash };
  },
});

export const apiTokensTouch = serverMutation({
  args: { id: v.string(), lastUsedAt: v.number() },
  handler: async (ctx, args) => {
    // Best-effort "last used" stamp. The tokens table is tiny (a handful of
    // rows per user), so a direct id scan is fine — no extra index needed.
    const target = (await ctx.db.query("apiTokens").collect()).find(
      (d) => d.id === args.id,
    );
    if (target) await ctx.db.patch(target._id, { lastUsedAt: args.lastUsedAt });
    return { ok: true };
  },
});
