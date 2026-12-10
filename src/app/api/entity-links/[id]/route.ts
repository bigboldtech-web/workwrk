// DELETE /api/entity-links/[id] — remove a single link.

import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { canMutateLinkFromSource, linkWriteRefusalFor } from "@/lib/entity-link-authz";
import { logActivity } from "@/lib/item-thread";
import { DEPENDENCY_RELATION } from "@/lib/items/dependency-rule";

async function ctx() {
  const session = await getServerSession(authOptions);
  if (!session?.user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  const u = session.user as { id?: string; organizationId?: string; accessLevel?: string };
  if (!u.id || !u.organizationId) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  return { userId: u.id, organizationId: u.organizationId, accessLevel: u.accessLevel ?? "EMPLOYEE" };
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const c = await ctx();
  if ("error" in c) return c.error;
  const { id } = await params;

  const existing = await prisma.entityLink.findFirst({
    where: { id, organizationId: c.organizationId },
    select: { id: true, sourceType: true, sourceId: true, targetType: true, targetId: true, relationKind: true },
  });
  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
  // A task dependency is removed where it is added (removeDependency): its
  // own permission rule (Can edit on either task) and an Activity line on
  // both tasks. Answered after the lookup, so it says nothing a 404 hides.
  if (existing.relationKind === DEPENDENCY_RELATION && existing.sourceType === "BOARD_ITEM" && existing.targetType === "BOARD_ITEM") {
    return NextResponse.json({ error: "Remove it from the task's Dependencies section." }, { status: 400 });
  }

  // Same governance-source edit gate the create path enforces.
  const session = { user: { id: c.userId, organizationId: c.organizationId, accessLevel: c.accessLevel } };
  const allowed = await canMutateLinkFromSource(session, c.organizationId, {
    type: existing.sourceType,
    id: existing.sourceId,
  });
  if (!allowed) return NextResponse.json({ error: "You can't edit links on this item." }, { status: 403 });
  // Removing a link takes content off its source, so it needs what adding one
  // does (node-rules P1): Can edit on the source and Can view on the target.
  const refused = await linkWriteRefusalFor(c, existing);
  if (refused) return NextResponse.json({ error: refused.error }, { status: refused.status });

  await prisma.entityLink.delete({ where: { id } });

  // The removal is recorded on the task the same way the create is, so the
  // Activity tab's attachments filter tells a whole story rather than half.
  if (existing.sourceType === "BOARD_ITEM") {
    await logActivity({
      organizationId: c.organizationId,
      itemId: existing.sourceId,
      actorId: c.userId,
      action: existing.targetType === "FILE" ? "ATTACHMENT_REMOVED" : "LINK_REMOVED",
      meta: {
        targetType: existing.targetType,
        targetId: existing.targetId,
        relationKind: existing.relationKind,
      },
    });
  }
  return NextResponse.json({ ok: true });
}
