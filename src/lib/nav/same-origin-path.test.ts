import { describe, expect, it } from "vitest";
import { isSameOriginPath } from "./same-origin-path";

describe("isSameOriginPath", () => {
  it("takes a path in this app", () => {
    expect(isSameOriginPath("/settings/members")).toBe(true);
    expect(isSameOriginPath("/item/abc?tab=comments#c1")).toBe(true);
  });

  it("refuses anything a browser would send to another host", () => {
    // Rafter 2026-12-08: "/\attacker.example/" passed the old check.
    for (const bad of ["//evil.example", "/\\evil.example/", "/\t/evil.example", "/\n/evil.example", "\\\\evil.example", "https://evil.example", "evil", "", null, undefined, 7]) {
      expect(isSameOriginPath(bad)).toBe(false);
    }
  });
});
