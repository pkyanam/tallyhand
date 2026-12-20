/**
 * Test helper: charge Convex functions for the documents a deployment reads.
 *
 * A real deployment counts every document an index range covers toward the
 * per-function limits, including those a `.filter()` then drops. The stock
 * simulator counts only what survives the filter, so a lookup that scans a
 * whole account passes every ordinary test. Beside each filtered query this
 * reads the documents it dropped, through the simulator's own system calls,
 * so the built-in limits (`transactionLimits: true`) trip where a deployment
 * would. A filtered query that stops early (`.first()`) is charged in full.
 */
import { convexTest } from "convex-test";
import schema from "../../../convex/schema";

type Syscalls = {
  syscall(op: string, args: string): string;
  asyncSyscall(op: string, args: string): Promise<string>;
};
type Operator = { filter?: unknown };

export function convexTestWithReadCost(modules: Record<string, () => Promise<unknown>>) {
  const t = convexTest({ schema, modules, transactionLimits: true });
  const real = (globalThis as unknown as { Convex: Syscalls }).Convex;
  const dropped = new Map<number, number>();
  const cost = { documents: 0 };
  const drain = async (queryId: number) => {
    for (;;) {
      if (JSON.parse(await real.asyncSyscall("1.0/queryStreamNext", JSON.stringify({ queryId }))).done) return;
      cost.documents++;
    }
  };
  const metered: Syscalls = {
    syscall(op, args) {
      const result = real.syscall(op, args);
      if (op !== "1.0/queryStream") return result;
      const { query } = JSON.parse(args) as { query: { operators: Operator[] } };
      const filters = query.operators.flatMap((o) => ("filter" in o ? [o.filter] : []));
      if (filters.length > 0) {
        const rest = { query: { ...query, operators: [{ filter: { $not: { $and: filters } } }] } };
        dropped.set(JSON.parse(result).queryId, JSON.parse(real.syscall(op, JSON.stringify(rest))).queryId);
      }
      return result;
    },
    async asyncSyscall(op, args) {
      if (op !== "1.0/queryStreamNext") return real.asyncSyscall(op, args);
      const { queryId } = JSON.parse(args) as { queryId: number };
      const rest = dropped.get(queryId);
      if (rest !== undefined) {
        dropped.delete(queryId);
        await drain(rest);
      }
      const result = await real.asyncSyscall(op, args);
      if (!JSON.parse(result).done) cost.documents++;
      return result;
    },
  };
  (globalThis as unknown as { Convex: Syscalls }).Convex = new Proxy(real, {
    get: (target, key) => (key in metered ? metered[key as keyof Syscalls] : Reflect.get(target, key)),
  });
  return {
    t,
    /** Put the simulator's own system calls back. */
    restore: () => { (globalThis as unknown as { Convex: Syscalls }).Convex = real; },
    /** Documents read while `work` runs. */
    async readsOf(work: () => Promise<unknown>): Promise<number> {
      cost.documents = 0;
      await work();
      return cost.documents;
    },
  };
}
