import { describe, it, expect } from "vitest";
import { describeItemActivity } from "./item-activity-describe";
import { ITEM_ACTIVITY_ACTIONS } from "./item-activity-kinds";

// The guard that matters: every action this product writes has a sentence.
// Without it, the next action added to the vocabulary silently reappears in the
// Activity tab as "start changed" — which is the bug this module removed.
describe("describeItemActivity completeness", () => {
  it("gives every declared action a sentence that is not the snake_case fallback", () => {
    // COMMENTED's real sentence happens to be its own snake_case form, so the
    // "not the fallback" heuristic cannot tell them apart. It is listed here
    // rather than weakening the check for every other action.
    const SENTENCE_EQUALS_FALLBACK = new Set(["COMMENTED"]);
    for (const action of ITEM_ACTIVITY_ACTIONS) {
      const fallback = action.toLowerCase().replace(/_/g, " ");
      const out = describeItemActivity({ action, meta: {} });
      if (!SENTENCE_EQUALS_FALLBACK.has(action)) {
        expect(out, `${action} fell through to the fallback`).not.toBe(fallback);
      }
      expect(out.length, `${action} rendered empty`).toBeGreaterThan(0);
    }
  });

  it("never prints the arrow glyph", () => {
    for (const action of ITEM_ACTIVITY_ACTIONS) {
      expect(describeItemActivity({ action, meta: { from: "a", to: "b" } })).not.toContain("→");
    }
  });

  it("still renders an unknown action as words rather than throwing", () => {
    expect(describeItemActivity({ action: "SOME_FUTURE_THING" })).toBe("some future thing");
  });
});

describe("describeItemActivity wording", () => {
  const statusLabel = (v: string) => (v === "TO_DO" ? "To do" : v === "DONE" ? "Done" : v);
  const personName = (id: string) => ({ u1: "Ada Lovelace", u2: "Grace Hopper" })[id] ?? null;
  const dateLabel = (iso: string) => iso.slice(0, 10);

  it("resolves status labels on both ends", () => {
    expect(
      describeItemActivity({ action: "STATUS_CHANGED", meta: { from: "TO_DO", to: "DONE" } }, { statusLabel }),
    ).toBe("changed status from To do to Done");
  });

  it("names the people added and removed", () => {
    expect(
      describeItemActivity(
        { action: "ASSIGNEES_CHANGED", meta: { added: ["u1"], removed: ["u2"] } },
        { personName },
      ),
    ).toBe("added Ada Lovelace and removed Grace Hopper as assignees");
  });

  it("counts people it cannot name instead of printing an id", () => {
    const out = describeItemActivity(
      { action: "ASSIGNEES_CHANGED", meta: { added: ["cmu6xikt5xvupmpvmw499cz5r"] } },
      { personName: () => null },
    );
    expect(out).not.toContain("cmu6x");
    expect(out).toBe("added someone as an assignee");
  });

  it("tells set, changed and cleared apart for dates", () => {
    expect(describeItemActivity({ action: "DUE_CHANGED", meta: { from: null, to: "2026-10-01T00:00:00.000Z" } }, { dateLabel }))
      .toBe("set the due date to 2026-10-01");
    expect(describeItemActivity({ action: "DUE_CHANGED", meta: { from: "2026-10-01T00:00:00.000Z", to: null } }, { dateLabel }))
      .toBe("cleared the due date");
    expect(describeItemActivity({ action: "START_CHANGED", meta: { from: "2026-09-01T00:00:00.000Z", to: "2026-09-08T00:00:00.000Z" } }, { dateLabel }))
      .toBe("changed the start date from 2026-09-01 to 2026-09-08");
  });

  it("names the fields that moved", () => {
    expect(describeItemActivity({ action: "FIELDS_UPDATED", meta: { fields: ["description"] } }))
      .toBe("updated description");
  });

  it("says when Fill with AI wrote the value", () => {
    expect(describeItemActivity({ action: "FIELDS_UPDATED", meta: { fields: ["summary"], via: "ai" } }))
      .toBe("filled summary with AI");
    // A linked List's own field is named only to its readers (listFields).
    expect(describeItemActivity({ action: "FIELDS_UPDATED", meta: { fields: [], via: "ai" } }))
      .toBe("filled a field with AI");
  });

  it("reports the subtasks a move carried with it", () => {
    expect(
      describeItemActivity({ action: "MOVED", meta: { subtasksMoved: 2, fromStatus: "TO_DO", toStatus: "TO_DO" } }),
    ).toBe("moved this task to another List with 2 subtasks");
  });
});

// docs/plans/mcp-server.md section 7 (step 3 "describe: the via sentence"):
// a row a connected AI app wrote (meta.via, stamped by item-thread.ts) says so.
describe("a row written through an AI app", () => {
  const via = (app: string) => ({ kind: "mcp", app });

  it("ends with via the app (MCP), for every action", () => {
    const label = (v: string) => (v === "DONE" ? "Done" : "To Do");
    expect(describeItemActivity({ action: "STATUS_CHANGED", meta: { from: "TO_DO", to: "DONE", via: via("Claude") } }, { statusLabel: label })).toBe(
      "changed status from To Do to Done via Claude (MCP)",
    );
    expect(describeItemActivity({ action: "COMMENTED", meta: { via: via("an app on this computer") } })).toBe("commented via an app on this computer (MCP)");
    for (const action of ITEM_ACTIVITY_ACTIONS) {
      expect(describeItemActivity({ action, meta: { via: via("Claude") } }).endsWith(" via Claude (MCP)"), action).toBe(true);
    }
  });

  it("guard: says nothing more for a person's own row, a Fill with AI row, or a via of another kind", () => {
    expect(describeItemActivity({ action: "COMMENTED", meta: {} })).toBe("commented");
    expect(describeItemActivity({ action: "FIELDS_UPDATED", meta: { fields: ["Effort"], via: "ai" } })).toBe("filled Effort with AI");
    expect(describeItemActivity({ action: "COMMENTED", meta: { via: { kind: "other", app: "X" } } })).toBe("commented");
    expect(describeItemActivity({ action: "COMMENTED", meta: { via: { kind: "mcp", app: "  " } } })).toBe("commented");
  });
});

describe("dependencies in the Activity tab (src/lib/items/dependencies.ts)", () => {
  const dep = (action: string, side?: string) => describeItemActivity({ action, meta: { targetType: "BOARD_ITEM", relationKind: "WAITING_ON", ...(side ? { side } : {}) } });

  it("says which way the dependency runs, from this task's side", () => {
    expect(dep("LINK_ADDED", "waiting_on")).toBe("made this task wait on another task");
    expect(dep("LINK_ADDED", "blocking")).toBe("made another task wait on this one");
    expect(dep("LINK_REMOVED", "waiting_on")).toBe("removed a task this one was waiting on");
    expect(dep("LINK_REMOVED", "blocking")).toBe("removed a task that was waiting on this one");
  });

  it("a row with no side (the generic link route's removal) reads from the waiting task", () => {
    expect(dep("LINK_REMOVED")).toBe("removed a task this one was waiting on");
  });

  it("other links read as before", () => {
    expect(describeItemActivity({ action: "LINK_ADDED", meta: { targetType: "NOTE", relationKind: "LINKED" } })).toBe("linked something to this task");
    expect(describeItemActivity({ action: "LINK_REMOVED", meta: {} })).toBe("removed a link from this task");
  });
});
