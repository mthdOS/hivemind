import { describe, expect, it } from "vitest";

import { contentHash, cosine, DUPLICATE_THRESHOLD, embed, nearestDuplicate } from "@/memory/embed";

const base =
  "pnpm install fails on node 25 with ERR_PNPM_UNSUPPORTED_ENGINE; set engine-strict=false in .npmrc";

describe("embed", () => {
  it("scores identical text 1", () => {
    expect(cosine(embed(base), embed(base))).toBeCloseTo(1, 5);
  });

  it("treats case and spacing changes as duplicates", () => {
    const variant = base.toUpperCase().replaceAll(" ", "   ");
    expect(cosine(embed(base), embed(variant))).toBeGreaterThanOrEqual(DUPLICATE_THRESHOLD);
  });

  it("does not treat a real rewording as a duplicate", () => {
    const reworded =
      "When the engine check rejects Node 25 during pnpm install, disable strict engines in the npmrc";
    expect(cosine(embed(base), embed(reworded))).toBeLessThan(DUPLICATE_THRESHOLD);
  });

  it("finds the nearest candidate at or above the threshold", () => {
    const hit = nearestDuplicate(base + ".", [
      { id: "other", text: "use corepack to pin the pnpm version" },
      { id: "same", text: base },
    ]);
    expect(hit?.id).toBe("same");
    expect(nearestDuplicate(base, [{ id: "other", text: "unrelated text entirely" }])).toBeNull();
  });

  it("hashes normalized content", () => {
    expect(contentHash("A  b", "C")).toBe(contentHash("a b", " c "));
    expect(contentHash("a", "b")).not.toBe(contentHash("a b", ""));
  });
});
