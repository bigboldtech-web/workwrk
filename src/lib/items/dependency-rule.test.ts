import { describe, expect, it } from "vitest";
import {
  assertNotBlocked,
  blockersFirst,
  dependencyEdgesWithin,
  blockedMessage,
  DependencyRefusal,
  listArchived,
  stillBlocking,
  unfinishedBlockersOf,
  wouldLoop,
  BLOCKED_CODE,
} from "./dependency-rule";
import type { StatusOption } from "@/lib/board-items-shared";

const SET: StatusOption[] = [
  { value: "TO_DO", label: "To do", color: "#999", group: "ACTIVE" },
  { value: "IN_PROGRESS", label: "In progress", color: "#00f", group: "ACTIVE" },
  { value: "DONE", label: "Done", color: "#0a0", group: "DONE" },
  { value: "CANCELLED", label: "Cancelled", color: "#a00", group: "CLOSED" },
];

interface Link { organizationId: string; sourceType: string; sourceId: string; targetType: string; targetId: string; relationKind: string }
interface Task { id: string; organizationId: string; status: string | null; boardId: string; archivedAt: Date | null }
interface List {
  id: string;
  organizationId: string;
  statuses: unknown;
  archivedAt: Date | null;
  space?: { archivedAt: Date | null } | null;
  folder?: { archivedAt: Date | null } | null;
}

/** An in-memory stand-in for the three tables the rule reads, honouring the filters it sends. */
function fakeDb(links: Link[], tasks: Task[], lists: List[]) {
  const inList = (v: unknown, f: unknown) => (f && typeof f === "object" && "in" in (f as object) ? ((f as { in: unknown[] }).in).includes(v) : f === undefined || v === f);
  const calls = { links: 0 };
  const db = {
    entityLink: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        calls.links += 1;
        return links.filter((l) =>
          inList(l.organizationId, where.organizationId) &&
          inList(l.relationKind, where.relationKind) &&
          inList(l.sourceType, where.sourceType) &&
          inList(l.sourceId, where.sourceId) &&
          inList(l.targetType, where.targetType) &&
          inList(l.targetId, where.targetId),
        );
      },
    },
    item: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        tasks.filter((t) => inList(t.organizationId, where.organizationId) && inList(t.id, where.id)),
    },
    board: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        lists.filter((b) => inList(b.organizationId, where.organizationId) && inList(b.id, where.id)),
    },
  };
  return { db: db as unknown as Parameters<typeof unfinishedBlockersOf>[0], calls };
}

const ORG = "org1";
const waits = (a: string, b: string, org = ORG): Link => ({ organizationId: org, sourceType: "BOARD_ITEM", sourceId: a, targetType: "BOARD_ITEM", targetId: b, relationKind: "WAITING_ON" });
const task = (id: string, status: string | null, over: Partial<Task> = {}): Task => ({ id, organizationId: ORG, status, boardId: "L1", archivedAt: null, ...over });
const LIST: List = { id: "L1", organizationId: ORG, statuses: SET, archivedAt: null };

describe("blockedMessage", () => {
  it("names how many, never which", () => {
    expect(blockedMessage(1)).toBe("This task is waiting on a task that is not done yet. Finish it first, or remove the dependency.");
    expect(blockedMessage(3)).toBe("This task is waiting on 3 tasks that are not done yet. Finish them first, or remove the dependency.");
    expect(blockedMessage(2, "tree")).toBe("This task or one of its subtasks is waiting on 2 tasks that are not done yet. Finish them first, or remove the dependency.");
  });

  it("is the refusal's body, with the code the clients branch on", () => {
    const r = new DependencyRefusal(2);
    expect(r.body).toEqual({ error: blockedMessage(2), code: BLOCKED_CODE, message: blockedMessage(2), unfinished: 2 });
  });
});

describe("stillBlocking", () => {
  const lists = new Map([
    ["L1", { statuses: SET, archived: false }],
    ["L2", { statuses: SET, archived: true }],
  ]);
  it("holds up while not done; done and closed (cancelled) release", () => {
    const out = stillBlocking(
      [
        { id: "a", status: "TO_DO", boardId: "L1", archivedAt: null },
        { id: "b", status: "IN_PROGRESS", boardId: "L1", archivedAt: null },
        { id: "c", status: "DONE", boardId: "L1", archivedAt: null },
        { id: "d", status: "CANCELLED", boardId: "L1", archivedAt: null },
      ],
      lists,
    );
    expect([...out].sort()).toEqual(["a", "b"]);
  });

  it("an archived task, a task in an archived List, or one whose List is gone holds nothing up", () => {
    const out = stillBlocking(
      [
        { id: "a", status: "TO_DO", boardId: "L1", archivedAt: new Date() },
        { id: "b", status: "TO_DO", boardId: "L2", archivedAt: null },
        { id: "c", status: "TO_DO", boardId: "GONE", archivedAt: null },
      ],
      lists,
    );
    expect(out.size).toBe(0);
  });

  it("a status missing from the List's set falls back to the shared done names", () => {
    const out = stillBlocking(
      [
        { id: "a", status: "COMPLETED", boardId: "L1", archivedAt: null },
        { id: "b", status: "WAITING", boardId: "L1", archivedAt: null },
      ],
      lists,
    );
    expect([...out]).toEqual(["b"]);
  });
});

describe("listArchived", () => {
  it("a List is out when it, its Space or its Folder is archived; a missing Space or Folder is not archived", () => {
    const at = new Date();
    expect(listArchived({ archivedAt: null })).toBe(false);
    expect(listArchived({ archivedAt: null, space: null, folder: null })).toBe(false);
    expect(listArchived({ archivedAt: null, space: { archivedAt: null }, folder: { archivedAt: null } })).toBe(false);
    expect(listArchived({ archivedAt: at })).toBe(true);
    expect(listArchived({ archivedAt: null, space: { archivedAt: at } })).toBe(true);
    expect(listArchived({ archivedAt: null, space: { archivedAt: null }, folder: { archivedAt: at } })).toBe(true);
  });
});

describe("unfinishedBlockersOf / assertNotBlocked", () => {
  it("maps each waiting task to its blockers that are not done", async () => {
    const { db } = fakeDb(
      [waits("A", "B"), waits("A", "C"), waits("D", "C")],
      [task("A", "TO_DO"), task("B", "TO_DO"), task("C", "DONE"), task("D", "TO_DO")],
      [LIST],
    );
    const out = await unfinishedBlockersOf(db, ORG, ["A", "D"]);
    expect(Object.fromEntries(out)).toEqual({ A: ["B"] });
  });

  it("a blocker in a List whose Space or Folder is archived holds nothing up", async () => {
    const inSpace: List = { id: "LS", organizationId: ORG, statuses: SET, archivedAt: null, space: { archivedAt: new Date() }, folder: null };
    const inFolder: List = { id: "LF", organizationId: ORG, statuses: SET, archivedAt: null, space: { archivedAt: null }, folder: { archivedAt: new Date() } };
    const { db } = fakeDb(
      [waits("A", "B"), waits("A", "C"), waits("A", "D")],
      [task("A", "TO_DO"), task("B", "TO_DO", { boardId: "LS" }), task("C", "TO_DO", { boardId: "LF" }), task("D", "TO_DO")],
      [LIST, inSpace, inFolder],
    );
    expect(Object.fromEntries(await unfinishedBlockersOf(db, ORG, ["A"]))).toEqual({ A: ["D"] });
  });

  it("a deleted blocker (no row) and another workspace's link hold nothing up", async () => {
    const { db } = fakeDb([waits("A", "GONE"), waits("A", "X", "org2")], [task("A", "TO_DO"), task("X", "TO_DO", { organizationId: "org2" })], [LIST]);
    expect((await unfinishedBlockersOf(db, ORG, ["A"])).size).toBe(0);
  });

  it("refuses with the number of distinct unfinished blockers", async () => {
    const { db } = fakeDb(
      [waits("A", "B"), waits("A", "C"), waits("S", "B")],
      [task("A", "TO_DO"), task("B", "TO_DO"), task("C", "IN_PROGRESS"), task("S", "TO_DO")],
      [LIST],
    );
    await expect(assertNotBlocked(db, ORG, ["A"])).rejects.toMatchObject({ code: BLOCKED_CODE, unfinished: 2 });
    // A tree: B is counted once though two tasks wait on it.
    await expect(assertNotBlocked(db, ORG, ["A", "S"], "tree")).rejects.toMatchObject({ unfinished: 2, message: blockedMessage(2, "tree") });
  });

  it("passes when every blocker is done, and reads nothing for no tasks", async () => {
    const { db, calls } = fakeDb([waits("A", "B")], [task("A", "TO_DO"), task("B", "DONE")], [LIST]);
    await expect(assertNotBlocked(db, ORG, ["A"])).resolves.toBeUndefined();
    const before = calls.links;
    await expect(assertNotBlocked(db, ORG, [])).resolves.toBeUndefined();
    expect(calls.links).toBe(before);
  });
});

describe("wouldLoop", () => {
  it("a task waiting on itself is a loop", async () => {
    const { db } = fakeDb([], [], []);
    expect(await wouldLoop(db, ORG, "A", "A")).toBe(true);
  });

  it("B already waiting on A, directly or through a chain, is a loop", async () => {
    const { db } = fakeDb([waits("B", "C"), waits("C", "A")], [], []);
    expect(await wouldLoop(db, ORG, "A", "B")).toBe(true);
    const direct = fakeDb([waits("B", "A")], [], []);
    expect(await wouldLoop(direct.db, ORG, "A", "B")).toBe(true);
  });

  it("a chain that never comes back is not, and a cycle elsewhere does not hang the walk", async () => {
    const { db } = fakeDb([waits("B", "C"), waits("C", "D"), waits("D", "C")], [], []);
    expect(await wouldLoop(db, ORG, "A", "B")).toBe(false);
  });

  it("only this workspace's links count", async () => {
    const { db } = fakeDb([waits("B", "A", "org2")], [], []);
    expect(await wouldLoop(db, ORG, "A", "B")).toBe(false);
  });
});

describe("blockersFirst (bulk status changes)", () => {
  const id = (r: { id: string }) => r.id;
  const rows = (...ids: string[]) => ids.map((x) => ({ id: x }));

  it("puts a task after the tasks it waits on, the rest in the order given", () => {
    // A waits on B, B waits on C; D is unrelated.
    const out = blockersFirst(rows("A", "D", "B", "C"), id, [{ waiter: "A", blocker: "B" }, { waiter: "B", blocker: "C" }]);
    expect(out.map(id)).toEqual(["D", "C", "B", "A"]);
  });

  it("ignores links to tasks outside the batch, and changes nothing without links", () => {
    expect(blockersFirst(rows("A", "B"), id, [{ waiter: "A", blocker: "X" }]).map(id)).toEqual(["A", "B"]);
    expect(blockersFirst(rows("B", "A"), id, []).map(id)).toEqual(["B", "A"]);
  });

  it("a loop from old data keeps the given order for what is left, and loses no row", () => {
    const out = blockersFirst(rows("A", "B", "C"), id, [{ waiter: "A", blocker: "B" }, { waiter: "B", blocker: "A" }]);
    expect(out.map(id)).toEqual(["C", "A", "B"]);
  });

  it("reads only links with both ends in the batch", async () => {
    const { db } = fakeDb([waits("A", "B"), waits("A", "X"), waits("Y", "B")], [], []);
    expect(await dependencyEdgesWithin(db, ORG, ["A", "B"])).toEqual([{ waiter: "A", blocker: "B" }]);
    expect(await dependencyEdgesWithin(db, ORG, ["A"])).toEqual([]);
  });
});
