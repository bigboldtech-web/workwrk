// POST /api/items/bulk: one patch, many tasks.
//
// Spec: docs/plans/ui-refresh/spec-work-home.md section 2 (/my-work, Data):
// "`POST /api/items/bulk` (new: `{ ids[], patch }`) for the bulk bar".
//
// WHY IT IS A ROUTE AND NOT A LOOP IN THE CLIENT. It already was a loop in the
// client: `board-table-view.tsx` fired one `PATCH /api/items/[id]` per selected
// row, so selecting forty tasks and setting a due date was forty requests,
// forty gates, forty activity rows and forty chances to half-apply. Worse, it
// had no way to report which ones failed, so a selection that spanned a List
// the viewer can only read looked like it worked.
//
// EVERY ROW IS GATED INDIVIDUALLY. There is no "bulk permission": a selection
// can span Lists, and the answer for each task is the answer `gateItem` gives
// for that task. The response says exactly what happened to each id, and the
// client's toast says "38 updated · 2 you can't edit" rather than nothing.
//
// PARTIAL SUCCESS IS THE CONTRACT, not a failure mode. The alternative is one
// transaction that rolls the whole selection back because one row was
// read-only, which loses work the viewer was allowed to do. So each row is
// applied on its own and the report is complete.

import { NextRequest, NextResponse } from "next/server";
import { statusGroupInWorkspace } from "@/lib/items/status-group.server";
import { resolveListStatus } from "@/lib/item-move";
import { z } from "zod";
import { itemCtx, gateItem } from "@/lib/item-gate";
import { archiveBoardItem, updateBoardItem } from "@/lib/board-items";
import { notifyItemAssigned, notifyItemStatusChanged, notifyNewAssignees } from "@/lib/notify-item";
import { unknownUserIds } from "@/lib/assignable";
import { getBoardStatuses } from "@/lib/board-items-shared";
import { validateLinkedStatus } from "@/lib/list-links";
import { listLinksAvailable, listReader, topLevelAncestor, withListLinks, type LinkRow } from "@/lib/list-links-server";
import { prisma } from "@/lib/prisma";
import { dispatchEvent } from "@/services/webhookDispatcher";
import { fieldChanges } from "@/lib/automation/field-changes";
import { blockersFirst, DependencyRefusal, dependencyEdgesWithin } from "@/lib/items/dependency-rule";

export const dynamic = "force-dynamic";

/** A selection bigger than this is a filter, not a selection. */
const MAX_IDS = 200;

const patchSchema = z.object({
  status: z.string().max(60).nullable().optional(),
  priority: z.enum(["URGENT", "HIGH", "NORMAL", "LOW"]).nullable().optional(),
  dueAt: z.string().datetime().nullable().optional(),
  startAt: z.string().datetime().nullable().optional(),
  // Shape-checked here, existence-checked against the org below. Bare
  // `z.string()` let a whitespace-only id and a 5000-character string through
  // into columns that carry no foreign key. See PATCH /api/items/[id].
  ownerId: z.string().trim().min(1).max(64).nullable().optional(),
  assigneeIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  /** The one destructive action the bar offers; it is a soft archive. */
  archive: z.literal(true).optional(),
}).refine(
  (v) => Object.keys(v).length > 0,
  { message: "Nothing to change" },
);

const bodySchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(MAX_IDS),
  patch: patchSchema,
  // Phase 5b: the List the selection was made in. Inside a SECONDARY List an
  // archive is refused per row (use_list_link), so the bulk bar can never
  // destroy tasks in their homes from a List they were only shared into.
  contextBoardId: z.string().min(1).max(64).optional(),
});

type RowOutcome =
  | { id: string; ok: true }
  | { id: string; ok: false; reason: "not_found" | "no_access" | "failed" | "invalid_status" | "use_list_link" | "blocked" };

export async function POST(req: NextRequest) {
  const c = await itemCtx();
  if ("error" in c) return c.error;

  const raw = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
      { status: 400 },
    );
  }

  const ids = Array.from(new Set(parsed.data.ids));
  const patch = parsed.data.patch;

  // Every assignee id is a real, live person in THIS organization. One check
  // for the whole batch, before a single row is written: a junk id merged into
  // two hundred tasks is two hundred phantom assignees no picker can remove.
  const proposedUserIds = [
    ...(patch.assigneeIds ?? []),
    ...(typeof patch.ownerId === "string" ? [patch.ownerId] : []),
  ];
  if (proposedUserIds.length > 0) {
    const unknown = await unknownUserIds(proposedUserIds, c.organizationId);
    if (unknown.length > 0) {
      return NextResponse.json(
        { error: "no_access", reason: "unknown_assignee", requestAccess: false },
        { status: 400 },
      );
    }
  }

  const results: RowOutcome[] = [];

  // Sequential, not parallel. Two hundred concurrent gates each firing three
  // access queries is a self-inflicted load spike, and a bulk edit is not a
  // latency-sensitive path: the bar shows a saving dot while it runs.
  let gated: Array<{ id: string; gate: Extract<Awaited<ReturnType<typeof gateItem>>, { item: unknown }> }> = [];
  for (const id of ids) {
    const gate = await gateItem(id, c, patch.archive ? "delete" : "edit");
    if ("error" in gate) {
      results.push({ id, ok: false, reason: gate.error.status === 404 ? "not_found" : "no_access" });
      continue;
    }
    gated.push({ id, gate });
  }

  // Phase 5b: which rows appear in other Lists. ONE link query over the batch
  // (subtasks answer through their top-level ancestor); an absent table means
  // no row has links, which is today's behaviour exactly.
  const needLinks = patch.status !== undefined || (!!patch.archive && !!parsed.data.contextBoardId);
  const linksByItem = new Map<string, LinkRow[]>();
  if (needLinks && gated.length && (await listLinksAvailable())) {
    const rootOf = new Map<string, string>();
    for (const g of gated) rootOf.set(g.id, g.gate.item.parentItemId ? (await topLevelAncestor(g.gate.item)).id : g.id);
    const links = await withListLinks(
      () => prisma.itemListLink.findMany({ where: { itemId: { in: Array.from(new Set(rootOf.values())) } } }),
      [] as LinkRow[],
    );
    for (const g of gated) {
      const root = rootOf.get(g.id) ?? g.id;
      linksByItem.set(g.id, links.filter((l) => l.itemId === root && l.boardId !== g.gate.item.boardId));
    }
  }
  const contextReadable = parsed.data.contextBoardId ? await listReader(c).row(parsed.data.contextBoardId) : null;

  // A status change saves the tasks others in the batch wait on first, so
  // "Done" over a task and the task it waits on completes both
  // (src/lib/items/dependency-rule.ts). The report keeps the request order.
  if (patch.status !== undefined && gated.length > 1) {
    const edges = await dependencyEdgesWithin(prisma, c.organizationId, gated.map((g) => g.id));
    gated = blockersFirst(gated, (g) => g.id, edges);
  }

  // The group the bulk status has in the Lists that declare it, read once.
  let statusHint: Awaited<ReturnType<typeof statusGroupInWorkspace>> | undefined;
  for (const { id, gate } of gated) {
    const rowLinks = linksByItem.get(id) ?? [];
    if (patch.archive && contextReadable && rowLinks.some((l) => l.boardId === contextReadable.id)) {
      results.push({ id, ok: false, reason: "use_list_link" });
      continue;
    }
    // The status each row gets: a linked row keeps the linked rule (its home
    // List's set, else refused); any other is translated into ITS List's set
    // by meaning (pen test 2026-11-28, V-39, the step 4b review: "SHIPPED"
    // from List B was written onto List A's tasks).
    let rowStatus = patch.status;
    if (patch.status !== undefined && patch.status !== null) {
      const verdict = validateLinkedStatus(patch.status, getBoardStatuses(gate.item.board), gate.item.status, rowLinks.length > 0);
      if (!verdict.ok) {
        results.push({ id, ok: false, reason: "invalid_status" });
        continue;
      }
      if (rowLinks.length === 0 && patch.status !== gate.item.status && !getBoardStatuses(gate.item.board).some((s) => s.value === patch.status)) {
        if (statusHint === undefined) statusHint = await statusGroupInWorkspace(c.organizationId, patch.status);
        rowStatus = resolveListStatus(getBoardStatuses(gate.item.board), patch.status, statusHint);
      }
    }
    try {
      if (patch.archive) {
        await archiveBoardItem(id, c.userId);
        results.push({ id, ok: true });
        continue;
      }

      const before = gate.item;
      const updated = await updateBoardItem(
        id,
        {
          ...(patch.status !== undefined ? { status: rowStatus } : {}),
          ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
          ...(patch.dueAt !== undefined ? { dueAt: patch.dueAt ? new Date(patch.dueAt) : null } : {}),
          ...(patch.startAt !== undefined ? { startAt: patch.startAt ? new Date(patch.startAt) : null } : {}),
          ...(patch.ownerId !== undefined ? { ownerId: patch.ownerId } : {}),
          ...(patch.assigneeIds !== undefined ? { assigneeIds: patch.assigneeIds } : {}),
        },
        c.userId,
      );

      // The same two notifications a single PATCH sends, on the same terms: a
      // real transition only, and never to the person who made it. A bulk edit
      // is not a reason for the people it touches to hear about it less.
      const target = { id, title: updated.title, dueAt: updated.dueAt ?? null };
      const ownerTold = patch.ownerId !== undefined && patch.ownerId && patch.ownerId !== before.ownerId ? patch.ownerId : null;
      if (ownerTold) {
        await notifyItemAssigned({
          organizationId: c.organizationId,
          item: target,
          ownerId: ownerTold,
          actorId: c.userId,
          reassigned: before.ownerId !== null,
        }).catch(() => {});
      }
      // Everyone newly on the task through bulk assignees (V-15).
      if (patch.assigneeIds !== undefined || patch.ownerId !== undefined) {
        await notifyNewAssignees({
          organizationId: c.organizationId,
          item: target,
          before: { ownerId: before.ownerId, assigneeIds: before.assigneeIds },
          after: { ownerId: updated.ownerId, assigneeIds: updated.assigneeIds },
          actorId: c.userId,
          alreadyTold: [ownerTold],
        }).catch(() => 0);
      }
      if (patch.status !== undefined && rowStatus !== before.status) {
        await notifyItemStatusChanged({
          organizationId: c.organizationId,
          item: target,
          board: before.board,
          previousStatus: before.status,
          status: updated.status,
          ownerId: updated.ownerId,
          actorId: c.userId,
          metadata: before.metadata,
        }).catch(() => {});
      }
      // The same automation events a single PATCH fires, so "when a task's
      // status changes" or "when Priority changes" never goes quiet because
      // the change came from the bulk bar. Fire-and-forget, never throws.
      try {
        const base = {
          id: updated.id,
          boardId: before.boardId,
          title: updated.title,
          status: updated.status,
          ownerId: updated.ownerId,
          assigneeId: updated.ownerId,
          priority: updated.priority,
          dueAt: updated.dueAt,
          actorId: c.userId,
          updatedAt: updated.updatedAt,
        };
        if (patch.status !== undefined && before.status !== updated.status) {
          dispatchEvent({ organizationId: c.organizationId, event: "task.status_changed", payload: { ...base, previousStatus: before.status } }).catch(() => {});
        }
        if (patch.ownerId !== undefined && before.ownerId !== updated.ownerId) {
          dispatchEvent({ organizationId: c.organizationId, event: "task.assignee_changed", payload: { ...base, previousAssigneeId: before.ownerId } }).catch(() => {});
        }
        const stored = updated as unknown as Record<string, unknown>;
        const saved: Record<string, unknown> = {};
        for (const key of ["priority", "dueAt", "startAt"] as const) if (patch[key] !== undefined) saved[key] = stored[key];
        const changes = fieldChanges(
          { priority: before.priority, dueAt: before.dueAt, startAt: before.startAt },
          saved,
        );
        for (const ch of changes) {
          dispatchEvent({
            organizationId: c.organizationId,
            event: "task.field_changed",
            payload: { ...base, startAt: updated.startAt, field: ch.field, value: ch.value, previousValue: ch.previousValue },
          }).catch(() => {});
        }
      } catch {
        /* the save already landed; an event pipe never fails it */
      }
      results.push({ id, ok: true });
    } catch (err) {
      // "blocked": the task waits on a task that is not done, so it was not
      // completed (src/lib/items/dependency-rule.ts); nothing of its row saved.
      results.push({ id, ok: false, reason: err instanceof DependencyRefusal ? "blocked" : "failed" });
    }
  }

  // The report keeps the order of the request, as it always has.
  const order = new Map(ids.map((id, i) => [id, i] as const));
  results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const updated = results.filter((r) => r.ok).length;
  return NextResponse.json({
    updated,
    skipped: results.length - updated,
    results,
  });
}
