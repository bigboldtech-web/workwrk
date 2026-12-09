// Task dependencies: reading, adding and removing them. The rule itself
// (what a dependency is, how it is stored, what it refuses) is in
// ./dependency-rule.ts, re-exported here.

import { prisma } from "@/lib/prisma";
import { getBoardStatuses, isDoneStatus } from "@/lib/board-items-shared";
import { idsWithRole, nodeRoles } from "@/lib/access/node-access";
import { escapeLike } from "@/lib/like-escape";
import { NOT_SYSTEM_ITEMS } from "@/lib/system-items";
import { refKey, roleAtLeast, type NodeCtx } from "@/lib/access/node-rules";
import { linkWriteRefusalFor } from "@/lib/entity-link-authz";
import { gateItem, type ItemCtx } from "@/lib/item-gate";
import { logActivity } from "@/lib/item-thread";
import { DEPENDENCY_RELATION, MAX_DEPENDENCIES, stillBlocking, wouldLoop } from "./dependency-rule";

export * from "./dependency-rule";

/**
 * Who is asking: the item gate's context (what every item route already
 * holds) and the access engine's node context (nodeCtxFromSession), which
 * answers every "can they open it" below.
 */
export type DependencyViewer = ItemCtx & { nodeCtx: NodeCtx };

/**
 * The tasks, of those given, this viewer can open: a reader of the task's
 * List, or the person it is owned by or assigned to (the assignment grant),
 * exactly as the task's own page and search decide. One read for all of
 * them, never a gate call per row.
 */
export async function openableTasks<T extends { id: string; boardId: string; ownerId: string | null; assigneeIds: string[] }>(
  viewer: DependencyViewer,
  tasks: readonly T[],
): Promise<T[]> {
  if (tasks.length === 0) return [];
  const decisions = await nodeRoles(viewer.nodeCtx, [...new Set(tasks.map((t) => t.boardId))].map((id) => ({ kind: "list" as const, id })));
  return tasks.filter(
    (t) =>
      roleAtLeast(decisions.get(refKey({ kind: "list", id: t.boardId }))?.role ?? "none", "VIEW") ||
      t.ownerId === viewer.userId ||
      t.assigneeIds.includes(viewer.userId),
  );
}

export interface DependencyRow {
  /** The link's id (what Remove deletes). */
  linkId: string;
  taskId: string;
  title: string;
  status: string | null;
  statusLabel: string;
  statusColor: string | null;
  done: boolean;
  listName: string;
  /** This viewer may remove it: Can edit on the task that waits. */
  canRemove: boolean;
}

export interface DependencyList {
  waitingOn: DependencyRow[];
  blocking: DependencyRow[];
  /** Tasks on each side this viewer cannot open: counted, never named. */
  hiddenWaitingOn: Array<{ linkId: string; done: boolean; canRemove: boolean }>;
  hiddenBlocking: number;
  /** Tasks this one waits on that are not done, readable or not: what holds
   *  it up. 0 once this task is done (a dependency added after it was
   *  completed, or a blocker reopened, does not undo it). */
  unfinished: number;
}

/** A task's dependencies as this viewer may see them. */
export async function listDependencies(viewer: DependencyViewer, itemId: string): Promise<DependencyList> {
  const org = viewer.organizationId;
  const [outLinks, inLinks] = await Promise.all([
    prisma.entityLink.findMany({
      where: { organizationId: org, relationKind: DEPENDENCY_RELATION, sourceType: "BOARD_ITEM", sourceId: itemId, targetType: "BOARD_ITEM" },
      select: { id: true, targetId: true },
      orderBy: { createdAt: "asc" },
      take: MAX_DEPENDENCIES,
    }),
    prisma.entityLink.findMany({
      where: { organizationId: org, relationKind: DEPENDENCY_RELATION, targetType: "BOARD_ITEM", targetId: itemId, sourceType: "BOARD_ITEM" },
      select: { id: true, sourceId: true },
      orderBy: { createdAt: "asc" },
      take: MAX_DEPENDENCIES,
    }),
  ]);
  const ids = [...new Set([...outLinks.map((l) => l.targetId), ...inLinks.map((l) => l.sourceId)])];
  const tasks = ids.length
    ? await prisma.item.findMany({
        where: { organizationId: org, id: { in: ids } },
        select: { id: true, title: true, status: true, boardId: true, ownerId: true, assigneeIds: true, archivedAt: true },
      })
    : [];
  const boards = tasks.length
    ? await prisma.board.findMany({
        where: { organizationId: org, id: { in: [...new Set(tasks.map((t) => t.boardId))] } },
        select: { id: true, name: true, statuses: true, archivedAt: true },
      })
    : [];
  const boardById = new Map(boards.map((b) => [b.id, b] as const));
  const lists = new Map(boards.map((b) => [b.id, { statuses: getBoardStatuses(b), archived: b.archivedAt !== null }] as const));
  // Gone, archived, or in an archived List: not shown and not counted, as the
  // rule does not count them.
  const live = tasks.filter((t) => !t.archivedAt && lists.has(t.boardId) && !lists.get(t.boardId)!.archived);
  const open = stillBlocking(live, lists);
  const openable = new Set((await openableTasks(viewer, live)).map((t) => t.id));
  const byId = new Map(live.map((t) => [t.id, t] as const));

  // Who may remove each one: Can edit on the task that waits (this one for
  // "Waiting on", the other for "Blocking"), as removeDependency decides.
  const canEdit = async (id: string) => !("error" in (await gateItem(id, viewer, "edit")));
  const blockingIds = inLinks.map((l) => l.sourceId).filter((id) => openable.has(id));
  const [editsThis, self, editsBlocking] = await Promise.all([
    canEdit(itemId),
    prisma.item.findFirst({ where: { id: itemId, organizationId: org }, select: { status: true, board: { select: { statuses: true } } } }),
    Promise.all(blockingIds.map(async (id) => [id, await canEdit(id)] as const)).then((pairs) => new Map(pairs)),
  ]);
  const selfDone = self ? isDoneStatus(getBoardStatuses(self.board), self.status) : false;

  const rowFor = (linkId: string, taskId: string, canRemove: boolean): DependencyRow | null => {
    const t = byId.get(taskId);
    if (!t || !openable.has(taskId)) return null;
    const statuses = lists.get(t.boardId)!.statuses;
    const opt = statuses.find((s) => s.value === t.status);
    return {
      linkId,
      taskId,
      title: t.title,
      status: t.status,
      statusLabel: opt?.label ?? (t.status ?? "").replace(/_/g, " "),
      statusColor: opt?.color ?? null,
      done: !open.has(taskId),
      listName: boardById.get(t.boardId)?.name ?? "",
      canRemove,
    };
  };

  const waitingOn: DependencyRow[] = [];
  const hiddenWaitingOn: Array<{ linkId: string; done: boolean; canRemove: boolean }> = [];
  for (const l of outLinks) {
    if (!byId.has(l.targetId)) continue;
    const row = rowFor(l.id, l.targetId, editsThis);
    if (row) waitingOn.push(row);
    else hiddenWaitingOn.push({ linkId: l.id, done: !open.has(l.targetId), canRemove: editsThis });
  }
  const blocking: DependencyRow[] = [];
  let hiddenBlocking = 0;
  for (const l of inLinks) {
    if (!byId.has(l.sourceId)) continue;
    const row = rowFor(l.id, l.sourceId, editsBlocking.get(l.sourceId) === true);
    if (row) blocking.push(row);
    else hiddenBlocking += 1;
  }
  const unfinished = selfDone ? 0 : outLinks.filter((l) => open.has(l.targetId)).length;
  return { waitingOn, blocking, hiddenWaitingOn, hiddenBlocking, unfinished };
}

/** Which side of the task the other one goes on. */
export type DependencySide = "waiting_on" | "blocking";

export type DependencyWrite =
  | { ok: true; linkId: string }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string };

/** The waiting task and the task it waits on, for a side picked on `itemId`. */
function endsOf(itemId: string, side: DependencySide, otherId: string): { waiter: string; blocker: string } {
  return side === "waiting_on" ? { waiter: itemId, blocker: otherId } : { waiter: otherId, blocker: itemId };
}

/**
 * Adds "waiter waits on blocker", from either side of `itemId`. Idempotent.
 * Refuses a task waiting on itself, a loop (B already waits, through any
 * chain, on A), a task or List that is archived, and more than
 * MAX_DEPENDENCIES on either side. The loop check and the write hold one
 * per-workspace lock, so two people adding A-waits-on-B and B-waits-on-A at
 * the same moment cannot both pass.
 */
export async function addDependency(
  viewer: DependencyViewer,
  itemId: string,
  side: DependencySide,
  otherId: string,
): Promise<DependencyWrite> {
  const org = viewer.organizationId;
  if (itemId === otherId) return { ok: false, status: 400, error: "A task can't wait on itself." };
  const { waiter, blocker } = endsOf(itemId, side, otherId);
  const live = await prisma.item.findMany({
    where: { organizationId: org, id: { in: [waiter, blocker] }, archivedAt: null, board: { archivedAt: null } },
    select: { id: true },
  });
  if (live.length < 2) return { ok: false, status: 404, error: "Not found" };
  // Can edit on the waiting task, Can view on the other (the placement rule).
  const refused = await linkWriteRefusalFor(viewer, { sourceType: "BOARD_ITEM", sourceId: waiter, targetType: "BOARD_ITEM", targetId: blocker });
  if (refused) {
    if (refused.status === 403 && side === "blocking") {
      return { ok: false, status: 403, error: "Only someone who can edit that task can make it wait on this one." };
    }
    return { ok: false, ...refused };
  }
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"task-deps:" + org}))`;
    const existing = await tx.entityLink.findFirst({
      where: { organizationId: org, relationKind: DEPENDENCY_RELATION, sourceType: "BOARD_ITEM", sourceId: waiter, targetType: "BOARD_ITEM", targetId: blocker },
      select: { id: true },
    });
    if (existing) return { ok: true as const, linkId: existing.id, created: false };
    const [waits, blocks] = await Promise.all([
      tx.entityLink.count({ where: { organizationId: org, relationKind: DEPENDENCY_RELATION, sourceType: "BOARD_ITEM", sourceId: waiter } }),
      tx.entityLink.count({ where: { organizationId: org, relationKind: DEPENDENCY_RELATION, targetType: "BOARD_ITEM", targetId: blocker } }),
    ]);
    if (waits >= MAX_DEPENDENCIES) {
      return { ok: false as const, status: 409 as const, error: `A task can wait on at most ${MAX_DEPENDENCIES} tasks.` };
    }
    if (blocks >= MAX_DEPENDENCIES) {
      return { ok: false as const, status: 409 as const, error: `At most ${MAX_DEPENDENCIES} tasks can wait on one task.` };
    }
    if (await wouldLoop(tx, org, waiter, blocker)) {
      return {
        ok: false as const,
        status: 409 as const,
        error: "These tasks would end up waiting on each other, and none of them could ever be completed.",
      };
    }
    const link = await tx.entityLink.create({
      data: {
        organizationId: org,
        sourceType: "BOARD_ITEM",
        sourceId: waiter,
        targetType: "BOARD_ITEM",
        targetId: blocker,
        relationKind: DEPENDENCY_RELATION,
        createdById: viewer.userId,
      },
      select: { id: true },
    });
    return { ok: true as const, linkId: link.id, created: true };
  }, { timeout: 30_000, maxWait: 10_000 });
  if (!outcome.ok) return outcome;
  if (outcome.created) {
    // Both tasks' Activity says so; neither names the other task, which a
    // reader of one may not be able to open.
    await Promise.all([
      logActivity({ organizationId: org, itemId: waiter, actorId: viewer.userId, action: "LINK_ADDED", meta: { targetType: "BOARD_ITEM", relationKind: DEPENDENCY_RELATION, side: "waiting_on" } }),
      logActivity({ organizationId: org, itemId: blocker, actorId: viewer.userId, action: "LINK_ADDED", meta: { targetType: "BOARD_ITEM", relationKind: DEPENDENCY_RELATION, side: "blocking" } }),
    ]);
  }
  return { ok: true, linkId: outcome.linkId };
}

/**
 * Removes one dependency of `itemId` (either side). Needs Can edit on the
 * waiting task only: the task it waits on may be one this person cannot
 * open (shown to them as "a task you can't open"), and taking a restriction
 * off a task they may edit is theirs to do.
 */
export async function removeDependency(viewer: DependencyViewer, itemId: string, linkId: string): Promise<DependencyWrite> {
  const org = viewer.organizationId;
  const link = await prisma.entityLink.findFirst({
    where: {
      id: linkId,
      organizationId: org,
      relationKind: DEPENDENCY_RELATION,
      sourceType: "BOARD_ITEM",
      targetType: "BOARD_ITEM",
      OR: [{ sourceId: itemId }, { targetId: itemId }],
    },
    select: { id: true, sourceId: true, targetId: true },
  });
  if (!link) return { ok: false, status: 404, error: "Not found" };
  const gate = await gateItem(link.sourceId, viewer, "edit");
  if ("error" in gate) {
    return { ok: false, status: 403, error: "Only someone who can edit the waiting task can remove this dependency." };
  }
  await prisma.entityLink.deleteMany({ where: { id: link.id, organizationId: org } });
  await Promise.all([
    logActivity({ organizationId: org, itemId: link.sourceId, actorId: viewer.userId, action: "LINK_REMOVED", meta: { targetType: "BOARD_ITEM", relationKind: DEPENDENCY_RELATION, side: "waiting_on" } }),
    logActivity({ organizationId: org, itemId: link.targetId, actorId: viewer.userId, action: "LINK_REMOVED", meta: { targetType: "BOARD_ITEM", relationKind: DEPENDENCY_RELATION, side: "blocking" } }),
  ]);
  return { ok: true, linkId: link.id };
}

export interface DependencyCandidate {
  id: string;
  title: string;
  listName: string;
  statusLabel: string;
  statusColor: string | null;
  done: boolean;
}

/**
 * Tasks the viewer may pick as a dependency of `item`: ones they can open,
 * not archived, not in an archived List, never the task itself. With no
 * query, the newest tasks in the task's own List (the common case: one step
 * of the same piece of work waits on another); with one, a title search
 * across every List they can open, as the search box finds tasks.
 */
export async function searchDependencyCandidates(
  viewer: DependencyViewer,
  item: { id: string; boardId: string },
  query: string,
): Promise<DependencyCandidate[]> {
  const org = viewer.organizationId;
  const needle = query.trim().slice(0, 80);
  // The Lists this viewer opens, IN the query, so a member whose newest
  // matches sit in Lists they cannot open still finds the ones they can
  // (an admin's answer is every List).
  const readableListIds = !needle
    ? null
    : [...(await idsWithRole(
        viewer.nodeCtx,
        "list",
        (await prisma.board.findMany({ where: { organizationId: org, archivedAt: null }, select: { id: true } })).map((b) => b.id),
      ))];
  const rows = await prisma.item.findMany({
    where: {
      organizationId: org,
      archivedAt: null,
      board: { archivedAt: null },
      ...NOT_SYSTEM_ITEMS,
      id: { not: item.id },
      ...(needle
        ? {
            title: { contains: escapeLike(needle), mode: "insensitive" as const },
            ...(readableListIds
              ? { OR: [{ boardId: { in: readableListIds } }, { ownerId: viewer.userId }, { assigneeIds: { has: viewer.userId } }] }
              : {}),
          }
        : { boardId: item.boardId }),
    },
    select: { id: true, title: true, status: true, boardId: true, ownerId: true, assigneeIds: true, archivedAt: true },
    orderBy: { updatedAt: "desc" },
    take: 60,
  });
  // The one read rule, again, over what the query found.
  const openable = (await openableTasks(viewer, rows)).slice(0, 20);
  const boards = openable.length
    ? await prisma.board.findMany({
        where: { organizationId: org, id: { in: [...new Set(openable.map((t) => t.boardId))] } },
        select: { id: true, name: true, statuses: true, archivedAt: true },
      })
    : [];
  const byBoard = new Map(boards.map((b) => [b.id, b] as const));
  const lists = new Map(boards.map((b) => [b.id, { statuses: getBoardStatuses(b), archived: b.archivedAt !== null }] as const));
  const open = stillBlocking(openable, lists);
  return openable.map((t) => {
    const opt = lists.get(t.boardId)?.statuses.find((s) => s.value === t.status);
    return {
      id: t.id,
      title: t.title,
      listName: byBoard.get(t.boardId)?.name ?? "",
      statusLabel: opt?.label ?? (t.status ?? "").replace(/_/g, " "),
      statusColor: opt?.color ?? null,
      done: !open.has(t.id),
    };
  });
}
