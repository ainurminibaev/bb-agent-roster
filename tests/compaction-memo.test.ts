import { describe, expect, it } from "vitest";
import { compactionMemoDue } from "../lib/reception-summary";

describe("compaction memo (0.6.3)", () => {
  it("is due once after a compaction newer than the last memo, only for mid-session orchestrators", () => {
    expect(compactionMemoDue("on", 100, 150)).toBe(true);
    expect(compactionMemoDue("on", 150, 150)).toBe(false);
    expect(compactionMemoDue("on", 200, 150)).toBe(false);
    expect(compactionMemoDue("on", 100, undefined)).toBe(false);
    expect(compactionMemoDue("off", 0, 150)).toBe(false);
    expect(compactionMemoDue(undefined, 0, 150)).toBe(false);
  });
});
