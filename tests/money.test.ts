// REQ-MN-01: display strings come from integer arithmetic.
import { describe, expect, it } from "vitest";
import { formatCents } from "../src/money.js";

describe("formatCents (REQ-MN-01)", () => {
  it("formats integer cents exactly", () => {
    expect(formatCents(0)).toBe("$0.00");
    expect(formatCents(10)).toBe("$0.10");
    expect(formatCents(30000)).toBe("$300.00");
    expect(formatCents(123456789)).toBe("$1,234,567.89");
    expect(formatCents(-50)).toBe("-$0.50");
  });
  it("refuses non-integers", () => {
    expect(() => formatCents(10.5)).toThrow();
  });
});
