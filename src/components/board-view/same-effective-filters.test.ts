import { describe, expect, it } from "vitest";
import { EMPTY_FILTERS, sameEffectiveFilters, type BoardFilters } from "./board-filter-bar";

const rule = (field: string, operator: "is" | "isNot" | "isSet" | "isNotSet" | "contains", value = "") =>
  ({ id: `${field}-${operator}-${value}`, field, operator, value });

const f = (over: Partial<BoardFilters>): BoardFilters => ({ ...EMPTY_FILTERS, ...over });

describe("sameEffectiveFilters: do two filters show the same tasks", () => {
  it("a rule with no value yet changes nothing", () => {
    expect(sameEffectiveFilters(f({}), f({ rules: [rule("status", "is", "")] }))).toBe(true);
    const shared = f({ rules: [rule("assignee", "is", "u1")] });
    expect(sameEffectiveFilters(shared, f({ rules: [rule("assignee", "is", "u1"), rule("tags", "is", "  ")] }))).toBe(true);
  });

  it("AND or OR over fewer than two working rules changes nothing", () => {
    expect(sameEffectiveFilters(
      f({ connector: "AND", rules: [rule("assignee", "is", "u1")] }),
      f({ connector: "OR", rules: [rule("assignee", "is", "u1")] }),
    )).toBe(true);
    expect(sameEffectiveFilters(
      f({ connector: "AND", rules: [rule("assignee", "is", "u1"), rule("status", "is", "TODO")] }),
      f({ connector: "OR", rules: [rule("assignee", "is", "u1"), rule("status", "is", "TODO")] }),
    )).toBe(false);
  });

  it("set and not set count as working rules though they carry no value", () => {
    expect(sameEffectiveFilters(f({}), f({ rules: [rule("assignee", "isNotSet")] }))).toBe(false);
  });

  it("a different person, hiding closed tasks, or a search is a different filter", () => {
    const a = f({ rules: [rule("assignee", "is", "u1")] });
    expect(sameEffectiveFilters(a, f({ rules: [rule("assignee", "is", "u2")] }))).toBe(false);
    expect(sameEffectiveFilters(a, { ...a, hideDone: true })).toBe(false);
    expect(sameEffectiveFilters(a, { ...a, search: "invoice" })).toBe(false);
    expect(sameEffectiveFilters(a, { ...a, search: "   " })).toBe(true);
  });

  it("ignores the ids rules are given on screen", () => {
    expect(sameEffectiveFilters(
      f({ rules: [{ ...rule("assignee", "is", "u1"), id: "one" }] }),
      f({ rules: [{ ...rule("assignee", "is", "u1"), id: "two" }] }),
    )).toBe(true);
  });
});
