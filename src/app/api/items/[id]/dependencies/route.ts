// /api/items/[id]/dependencies: a task's dependencies (src/lib/items/dependencies.ts).
//
// GET              the tasks it waits on and the tasks waiting on it, as the
//                  viewer may see them (others counted, never named), and
//                  how many it waits on that are not done.
// GET ?pick=1&q=   tasks the viewer may pick: with no q (or one letter), the
//                  newest in the List they reached this task through; from
//                  two letters, a title search across the Lists they can open.
// POST { side: "waiting_on" | "blocking", taskId }
//                  this task waits on taskId, or taskId waits on this task.
//
// Every call is gated on the task first (gateItem "view", the one item
// gate); adding also needs Can edit on whichever task would wait.

import { NextResponse } from "next/server";
import { z } from "zod";
import { gateItem, itemCtx } from "@/lib/item-gate";
import { nodeCtxFromSession } from "@/lib/access/node-access";
import { addDependency, listDependencies, searchDependencyCandidates, type DependencyViewer } from "@/lib/items/dependencies";

const noStore = { "Cache-Control": "no-store" };

/** The item gate's context plus the access engine's, or the 401. */
async function viewer(): Promise<{ error: NextResponse } | DependencyViewer> {
  const c = await itemCtx();
  if ("error" in c) return c;
  const nodeCtx = await nodeCtxFromSession();
  if (!nodeCtx) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  return { ...c, nodeCtx };
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const c = await viewer();
  if ("error" in c) return c.error;
  const { id } = await params;
  const gate = await gateItem(id, c, "view");
  if ("error" in gate) return gate.error;
  const url = new URL(req.url);
  if (url.searchParams.get("pick") === "1") {
    // A reader who holds the task only through a linked List browses that
    // List, never the home they are not shown.
    const browseList = gate.viaLinkedList?.id ?? gate.item.boardId;
    const candidates = await searchDependencyCandidates(c, { id: gate.item.id, boardId: browseList }, url.searchParams.get("q") ?? "");
    return NextResponse.json({ candidates }, { headers: noStore });
  }
  const deps = await listDependencies(c, gate.item.id);
  return NextResponse.json(deps, { headers: noStore });
}

const addSchema = z.object({
  side: z.enum(["waiting_on", "blocking"]),
  taskId: z.string().trim().min(1).max(64),
});

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const c = await viewer();
  if ("error" in c) return c.error;
  const { id } = await params;
  const gate = await gateItem(id, c, "view");
  if ("error" in gate) return gate.error;
  const parsed = addSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  const res = await addDependency(c, gate.item.id, parsed.data.side, parsed.data.taskId);
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ linkId: res.linkId }, { status: 201 });
}
