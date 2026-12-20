/// <reference types="vite/client" />
/**
 * Test helper: one empty workspace on each storage backend, so a rule that
 * must hold everywhere is tested everywhere. SQLite and Convex (simulated) run
 * their real code; Postgres and Neon run the real provider over a small
 * in-memory stand-in for the drizzle query builder, which checks logic but not
 * SQL. The caller's test file needs `// @vitest-environment jsdom` and
 * `import "fake-indexeddb/auto"` for the browser backend.
 */
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { getTableColumns, type Table } from "drizzle-orm";
import convexSchema from "../../../convex/schema";
import { makeSqliteProvider } from "@/server/sqlite-provider";
import type { StorageProvider } from "@/core/storage";
import { ConvexStorageProvider } from "./convex-provider";
import { DexieStorageProvider } from "./dexie-provider";
import { NeonStorageProvider } from "./neon-provider";
import { PostgresStorageProvider, type ConditionOps, type DbLike } from "./postgres-provider";
import { getDB, resetDbSingletonForTests } from "./schema";

const modules = import.meta.glob("../../../convex/**/*.{ts,js}");
type Row = Record<string, unknown>;
type Test = (row: Row, table: Table) => boolean;

const ops = {
  eq: (column: unknown, value: unknown): Test => (row, table) =>
    row[Object.entries(getTableColumns(table)).find(([, c]) => c === column)![0]] === value,
  and: (...all: Test[]): Test => (row, table) => all.every((test) => test(row, table)),
  or: (...any: Test[]): Test => (row, table) => any.some((test) => test(row, table)),
  desc: () => undefined,
  gt: () => { throw new Error("not simulated"); },
} as unknown as ConditionOps;

/** Rows by table; transactions run one at a time and roll back when they throw. */
export function memoryPostgres(): DbLike {
  const tables = new Map<Table, Row[]>();
  const rowsOf = (table: Table) => tables.get(table) ?? (tables.set(table, []), tables.get(table)!);
  const known = (table: Table, values: Row) =>
    Object.fromEntries(Object.entries(values).filter(([key, value]) => key in getTableColumns(table) && value !== undefined));
  let queue: Promise<unknown> = Promise.resolve();
  const chain = (run: (parts: Record<string, unknown>) => Row[]) => {
    const parts: Record<string, unknown> = {};
    const builder: Record<string, unknown> = {
      then: (ok: (rows: Row[]) => unknown, fail: (error: unknown) => unknown) =>
        Promise.resolve().then(() => structuredClone(run(parts))).then(ok, fail),
    };
    for (const step of ["from", "where", "limit", "orderBy", "for", "values", "set", "returning"])
      builder[step] = (value: unknown) => { parts[step] = value; return builder; };
    return builder;
  };
  const matching = (table: Table, where: unknown) => rowsOf(table).filter((row) => !where || (where as Test)(row, table));
  const db: DbLike = {
    select: () => chain((p) => matching(p.from as Table, p.where).slice(0, (p.limit as number) ?? Infinity)),
    insert: (table) => chain((p) => {
      const row = known(table as Table, p.values as Row);
      if (row.id !== undefined && rowsOf(table as Table).some((other) => other.id === row.id)) throw Object.assign(new Error("duplicate key"), { code: "23505" });
      rowsOf(table as Table).push(row);
      return [row];
    }),
    update: (table) => chain((p) => matching(table as Table, p.where).map((row) => Object.assign(row, known(table as Table, p.set as Row)))),
    delete: (table) => chain((p) => { const gone = new Set(matching(table as Table, p.where)); tables.set(table as Table, rowsOf(table as Table).filter((row) => !gone.has(row))); return []; }),
    transaction: (work) => {
      const run = queue.then(async () => {
        const before = new Map([...tables].map(([table, rows]) => [table, structuredClone(rows)]));
        try { return await work(db); }
        catch (error) { tables.clear(); before.forEach((rows, table) => tables.set(table, rows)); throw error; }
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
  return db;
}

export function convexBackend(owner = "owner"): StorageProvider {
  const t = convexTest(convexSchema, modules).withIdentity({ subject: owner, role: "member" });
  return new ConvexStorageProvider({
    query: (path, args) => t.query(makeFunctionReference<"query">(path), args),
    mutation: (path, args) => t.mutation(makeFunctionReference<"mutation">(path), args),
  }, owner);
}

export const BACKENDS: Array<[name: string, open: () => Promise<StorageProvider>]> = [
  ["sqlite", async () => makeSqliteProvider(":memory:")],
  ["convex", async () => convexBackend()],
  ["postgres", async () => new PostgresStorageProvider(memoryPostgres(), "owner", ops)],
  ["neon", async () => new NeonStorageProvider(memoryPostgres(), "owner", ops)],
  ["dexie", async () => { await getDB().delete(); resetDbSingletonForTests(); return new DexieStorageProvider(); }],
];
