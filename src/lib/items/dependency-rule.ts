// Task dependencies, the rule (founder 2026-12-09: "there should be an option to add
// dependencies; unless I complete the dependencies, I cannot complete the
// task").
//
// ONE STORED SHAPE. "A waits on B" is an EntityLink
//   { source: BOARD_ITEM A, target: BOARD_ITEM B, relationKind: WAITING_ON }.
// "A blocks B" is the same fact seen from A, so it is stored as B waits on A,
// never as a BLOCKS row: one row per dependency, read from either side
// (A's "Waiting on" is its WAITING_ON links out, its "Blocking" the
// WAITING_ON links in). The generic /api/entity-links route refuses both
// dependency kinds, so this module is the only writer.
//
// WHO MAY ADD ONE. A dependency restricts the WAITING task (it cannot be
// completed), so adding one is an edit of that task: Can edit on the waiting
// task, Can view on the other, the placement rule every link follows
// (linkWriteRefusalFor). Someone who can only view a task can never stop it
// being completed. Removing one needs Can edit on EITHER task, so the editors
// of a task can always clear what waits on it.
//
// THE RULE. A task whose status would cross from not done into its List's
// done group (isDoneStatus, the product's one done rule; completionStep's
// "enter") is refused while any task it waits on is not done. It is checked
// in the status write's own transaction (updateBoardItem, moveBoardItem), so
// every path that completes a task is held to it: the task page, a Board
// drag, the List's checkbox, bulk edits, automations, Ask AI and MCP. A
// blocker that is archived, deleted, or in an archived List no longer holds
// anything up. Reopening a task, or completing the task others wait on, is
// never refused. A List whose status set changes so that a status becomes a
// done one is not refused (that is the List's shape changing, not a person
// completing a task).
//
// The refusal names no task: the person completing may not be able to open
// the tasks it waits on. The task's Dependencies section names the ones they
// can open.
//
// This file is the rule alone, with no access code, so the status writes
// (src/lib/board-items.ts) can hold every completion to it. Reading,
// adding and removing dependencies: ./dependencies.ts.

import type { Prisma } from "@/generated/prisma";
import { getBoardStatuses, isDoneStatus, type StatusOption } from "@/lib/board-items-shared";

export const DEPENDENCY_RELATION = "WAITING_ON" as const;
export const BLOCKED_CODE = "blocked_by_dependencies" as const;

/** At most this many tasks one task waits on, and this many it blocks. */
export const MAX_DEPENDENCIES = 50;

/** How far the loop check walks (tasks, and chain depth: one query per
 *  level, under the workspace's lock) before it refuses rather than guess. */
const MAX_WALK = 2000;
const MAX_DEPTH = 100;

type Db = Pick<Prisma.TransactionClient, "entityLink" | "item" | "board">;

/** The refusal text (pure). `scope` says whether the tasks moved were one or a tree. */
export function blockedMessage(unfinished: number, scope: "task" | "tree" = "task"): string {
  const what = unfinished === 1 ? "a task that is not done yet" : `${unfinished} tasks that are not done yet`;
  const who = scope === "tree" ? "This task or one of its subtasks" : "This task";
  return `${who} is waiting on ${what}. Finish ${unfinished === 1 ? "it" : "them"} first, or remove the dependency.`;
}

/** A status write refused because the task waits on unfinished tasks. */
export class DependencyRefusal extends Error {
  readonly code = BLOCKED_CODE;
  constructor(readonly unfinished: number, scope: "task" | "tree" = "task") {
    super(blockedMessage(unfinished, scope));
  }
  /** The 409 body every route answers with (`error` is a sentence, so accessMessage shows it as is). */
  get body(): { error: string; code: typeof BLOCKED_CODE; message: string; unfinished: number } {
    return { error: this.message, code: BLOCKED_CODE, message: this.message, unfinished: this.unfinished };
  }
}

/** The List columns the rule reads: its statuses, and whether it, its
 *  Space or its Folder is archived (archiving a Space or a Folder does not
 *  archive its Lists, and their tasks leave every view all the same). */
export const LIST_RULE_SELECT = {
  id: true,
  statuses: true,
  archivedAt: true,
  space: { select: { archivedAt: true } },
  folder: { select: { archivedAt: true } },
} as const;

/** A List row read with LIST_RULE_SELECT is archived, or sits in an archived Space or Folder (pure). */
export function listArchived(b: { archivedAt: Date | null; space?: { archivedAt: Date | null } | null; folder?: { archivedAt: Date | null } | null }): boolean {
  return b.archivedAt !== null || (b.space?.archivedAt ?? null) !== null || (b.folder?.archivedAt ?? null) !== null;
}

/**
 * Of the blockers given, the ids that still hold their waiter up (pure): a
 * blocker that is missing (deleted), archived, or in an archived or missing
 * List (or a List in an archived Space or Folder) does not; one whose status
 * is in its own List's done group does not.
 */
export function stillBlocking(
  blockers: ReadonlyArray<{ id: string; status: string | null; boardId: string; archivedAt: Date | null }>,
  lists: ReadonlyMap<string, { statuses: readonly StatusOption[]; archived: boolean }>,
): Set<string> {
  const out = new Set<string>();
  for (const b of blockers) {
    if (b.archivedAt) continue;
    const list = lists.get(b.boardId);
    if (!list || list.archived) continue;
    if (!isDoneStatus(list.statuses, b.status)) out.add(b.id);
  }
  return out;
}

/** For each task given, the ids of the tasks it waits on that are not done. */
export async function unfinishedBlockersOf(
  db: Db,
  organizationId: string,
  itemIds: readonly string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (itemIds.length === 0) return out;
  const links = await db.entityLink.findMany({
    where: {
      organizationId,
      relationKind: DEPENDENCY_RELATION,
      sourceType: "BOARD_ITEM",
      sourceId: { in: [...new Set(itemIds)] },
      targetType: "BOARD_ITEM",
    },
    select: { sourceId: true, targetId: true },
  });
  if (links.length === 0) return out;
  const blockers = await db.item.findMany({
    where: { organizationId, id: { in: [...new Set(links.map((l) => l.targetId))] } },
    select: { id: true, status: true, boardId: true, archivedAt: true },
  });
  const boards = await db.board.findMany({
    where: { organizationId, id: { in: [...new Set(blockers.map((b) => b.boardId))] } },
    select: LIST_RULE_SELECT,
  });
  const lists = new Map(boards.map((b) => [b.id, { statuses: getBoardStatuses(b), archived: listArchived(b) }] as const));
  const open = stillBlocking(blockers, lists);
  for (const l of links) {
    if (!open.has(l.targetId)) continue;
    const list = out.get(l.sourceId) ?? [];
    list.push(l.targetId);
    out.set(l.sourceId, list);
  }
  return out;
}

/**
 * Throws a DependencyRefusal when any of these tasks, each about to enter its
 * done group, waits on a task that is not done. Run it in the status write's
 * transaction (pass `tx`), so the refusal rolls the whole write back.
 */
export async function assertNotBlocked(
  db: Db,
  organizationId: string,
  enteringDone: readonly string[],
  scope: "task" | "tree" = "task",
): Promise<void> {
  if (enteringDone.length === 0) return;
  const blocked = await unfinishedBlockersOf(db, organizationId, enteringDone);
  if (blocked.size === 0) return;
  const unfinished = new Set([...blocked.values()].flat()).size;
  throw new DependencyRefusal(unfinished, scope);
}

/**
 * Whether "waiter waits on blocker" would close a loop: true when the blocker
 * already waits, directly or through others, on the waiter. Walks the
 * WAITING_ON links out of the blocker, one query per level. A walk past
 * MAX_WALK tasks or MAX_DEPTH levels answers true (refuse) rather than guess.
 */
export async function wouldLoop(db: Db, organizationId: string, waiterId: string, blockerId: string): Promise<boolean> {
  if (waiterId === blockerId) return true;
  const seen = new Set<string>([blockerId]);
  let frontier = [blockerId];
  for (let depth = 0; frontier.length > 0; depth += 1) {
    if (depth >= MAX_DEPTH) return true;
    const next = await db.entityLink.findMany({
      where: {
        organizationId,
        relationKind: DEPENDENCY_RELATION,
        sourceType: "BOARD_ITEM",
        sourceId: { in: frontier },
        targetType: "BOARD_ITEM",
      },
      select: { targetId: true },
    });
    frontier = [];
    for (const { targetId } of next) {
      if (targetId === waiterId) return true;
      if (seen.has(targetId)) continue;
      seen.add(targetId);
      frontier.push(targetId);
    }
    if (seen.size > MAX_WALK) return true;
  }
  return false;
}

/**
 * Rows in an order where every task comes after the tasks it waits on among
 * them, otherwise in the order given (pure). A bulk "Done" over A and B,
 * with A waiting on B, then completes B first and A after it, instead of
 * refusing A because B was still open when A's turn came. A loop (refused
 * at creation, so only from old data) keeps the given order for what is left.
 */
export function blockersFirst<T>(
  rows: readonly T[],
  idOf: (row: T) => string,
  edges: ReadonlyArray<{ waiter: string; blocker: string }>,
): T[] {
  const ids = new Set(rows.map(idOf));
  const waitsOn = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.waiter === e.blocker || !ids.has(e.waiter) || !ids.has(e.blocker)) continue;
    const set = waitsOn.get(e.waiter) ?? new Set<string>();
    set.add(e.blocker);
    waitsOn.set(e.waiter, set);
  }
  if (waitsOn.size === 0) return [...rows];
  const out: T[] = [];
  const placed = new Set<string>();
  let left = [...rows];
  while (left.length > 0) {
    const ready = left.filter((r) => [...(waitsOn.get(idOf(r)) ?? [])].every((b) => placed.has(b)));
    if (ready.length === 0) {
      out.push(...left);
      break;
    }
    for (const r of ready) {
      out.push(r);
      placed.add(idOf(r));
    }
    left = left.filter((r) => !placed.has(idOf(r)));
  }
  return out;
}

/** The dependencies between these tasks (both ends among them). */
export async function dependencyEdgesWithin(
  db: Db,
  organizationId: string,
  itemIds: readonly string[],
): Promise<Array<{ waiter: string; blocker: string }>> {
  if (itemIds.length < 2) return [];
  const ids = [...new Set(itemIds)];
  const rows = await db.entityLink.findMany({
    where: { organizationId, relationKind: DEPENDENCY_RELATION, sourceType: "BOARD_ITEM", sourceId: { in: ids }, targetType: "BOARD_ITEM", targetId: { in: ids } },
    select: { sourceId: true, targetId: true },
  });
  return rows.map((r) => ({ waiter: r.sourceId, blocker: r.targetId }));
}
