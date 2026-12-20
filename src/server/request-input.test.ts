import { describe, expect, it } from "vitest";
import { repeatedField } from "./request-input";

describe("a field named twice in a request body", () => {
  it("is found however much white space comes before its colon", () => {
    for (const gap of [0, 1, 63, 64, 70, 5000]) {
      const space = " \n\t".repeat(gap).slice(0, gap);
      expect(repeatedField(`{"dryRun":true,"invoiceIds":["a"],"dryRun"${space}:false}`), `gap ${gap}`).toBe("dryRun");
    }
  });

  it("is found when spelled with an escape, and not confused with values or other objects", () => {
    expect(repeatedField('{"dryRun":true,"dry\\u0052un":false}')).toBe("dryRun");
    expect(repeatedField('{"a":"a","b":{"a":1},"c":[{"a":1},{"a":2}]}')).toBeUndefined();
    expect(repeatedField('{"a":"x" , "b":"a"}')).toBeUndefined();
  });

  it("reads a long body in one pass", () => {
    const body = JSON.stringify({ items: Array.from({ length: 20000 }, (_, i) => ({ id: `t${i}`, note: " ".repeat(40) })) });
    const started = performance.now();
    expect(repeatedField(body)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
