// DELETE /api/items/[id]/dependencies/[linkId]: removes one dependency of
// this task, on either side (src/lib/items/dependencies.ts removeDependency:
// Can edit on the waiting task).

import { NextResponse } from "next/server";
import { gateItem, itemCtx } from "@/lib/item-gate";
import { nodeCtxFromSession } from "@/lib/access/node-access";
import { removeDependency } from "@/lib/items/dependencies";

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string; linkId: string }> }) {
  const c = await itemCtx();
  if ("error" in c) return c.error;
  const nodeCtx = await nodeCtxFromSession();
  if (!nodeCtx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id, linkId } = await params;
  const gate = await gateItem(id, c, "view");
  if ("error" in gate) return gate.error;
  const res = await removeDependency({ ...c, nodeCtx }, gate.item.id, linkId);
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ ok: true });
}
