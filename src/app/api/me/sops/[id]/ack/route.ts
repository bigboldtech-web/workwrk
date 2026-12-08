// POST /api/me/sops/[id]/ack
//   Body: { note?: string }
//
// Acknowledge an SOP assigned to the current user. Flips the
// SOPAssignment to COMPLETED, stamps completedAt + stepsCompleted,
// and merges the user's note into the assignment's progress JSON so
// admins reviewing /sops can see what was attested.

import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { z } from "zod";
import { prisma } from "@/lib/prisma";

const bodySchema = z.object({
  note: z.string().max(1000).optional(),
});

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const u = session.user as { id?: string; organizationId?: string };
  if (!u.id || !u.organizationId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const parsed = bodySchema.safeParse(body ?? {});
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid body", issues: parsed.error.issues }, { status: 400 });
  }

  const assignment = await prisma.sOPAssignment.findUnique({
    where: { id },
    select: { id: true, sopId: true, userId: true, status: true, stepsTotal: true, progress: true, sop: { select: { sopType: true } } },
  });
  if (!assignment || assignment.userId !== u.id) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  // A checklist is completed by running it (its steps, its compliance score),
  // never by an acknowledgement: this would record it done at 100 with no
  // step ticked. Both screens offer Acknowledge only on the other kinds.
  if (assignment.sop.sopType === "CHECKLIST") {
    return NextResponse.json({ error: "A checklist is completed by running it" }, { status: 400 });
  }
  if (assignment.status === "COMPLETED") {
    return NextResponse.json({ assignment, alreadyAcknowledged: true });
  }

  const priorProgress = (assignment.progress && typeof assignment.progress === "object")
    ? (assignment.progress as Record<string, unknown>)
    : {};
  const nextProgress = {
    ...priorProgress,
    ackedAt: new Date().toISOString(),
    ackNote: parsed.data.note ?? null,
  };

  const completedAt = new Date();
  const updated = await prisma.sOPAssignment.update({
    where: { id },
    data: {
      status: "COMPLETED",
      completedAt,
      stepsCompleted: assignment.stepsTotal || 1,
      progress: nextProgress as object,
    },
  });

  // Mirror the completion into SOPCompliance — the dashboard, analytics
  // and review surfaces aggregate that table, not SOPAssignment, so an
  // acknowledgment must land there too. Keyed by (sopId, userId) via
  // find-then-write (the PK is a cuid; there is no compound unique).
  // Reference SOPs have stepsTotal 0 — record 1/1 so ratio surfaces
  // read a full attestation, matching stepsCompleted above.
  const stepsDone = assignment.stepsTotal || 1;
  const complianceData = {
    period: completedAt.toISOString().slice(0, 7), // YYYY-MM
    stepsTotal: stepsDone,
    stepsCompleted: stepsDone,
    score: 100,
    notes: parsed.data.note ?? null,
    completedAt,
  };
  const existingCompliance = await prisma.sOPCompliance.findFirst({
    where: { sopId: assignment.sopId, userId: u.id },
    select: { id: true },
  });
  if (existingCompliance) {
    await prisma.sOPCompliance.update({
      where: { id: existingCompliance.id },
      data: complianceData,
    });
  } else {
    await prisma.sOPCompliance.create({
      data: { sopId: assignment.sopId, userId: u.id, ...complianceData },
    });
  }

  return NextResponse.json({ assignment: updated });
}

// DELETE /api/me/sops/[id]/ack (spec-process section 2 `/sops/my-sops`, the
// "Acknowledged · Undo" toast): reverse an acknowledgement within the undo
// window. The assignment goes back to ASSIGNED and the mirrored compliance
// row is reopened; the attestation note stays in the progress JSON.
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const u = session.user as { id?: string; organizationId?: string };
  if (!u.id || !u.organizationId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const assignment = await prisma.sOPAssignment.findUnique({
    where: { id },
    select: { id: true, sopId: true, userId: true, status: true, progress: true, sop: { select: { sopType: true } } },
  });
  if (!assignment || assignment.userId !== u.id) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  // Nor is a checklist reopened here: its completion came from a run, and
  // undoing an acknowledgement must not erase that run's compliance record.
  if (assignment.sop.sopType === "CHECKLIST") {
    return NextResponse.json({ error: "A checklist is completed by running it" }, { status: 400 });
  }
  if (assignment.status !== "COMPLETED") {
    return NextResponse.json({ assignment, alreadyOpen: true });
  }

  const priorProgress = (assignment.progress && typeof assignment.progress === "object")
    ? (assignment.progress as Record<string, unknown>)
    : {};
  const updated = await prisma.sOPAssignment.update({
    where: { id },
    data: {
      status: "ASSIGNED",
      completedAt: null,
      stepsCompleted: 0,
      progress: { ...priorProgress, ackUndoneAt: new Date().toISOString() } as object,
    },
  });
  const existingCompliance = await prisma.sOPCompliance.findFirst({
    where: { sopId: assignment.sopId, userId: u.id },
    select: { id: true },
  });
  if (existingCompliance) {
    await prisma.sOPCompliance.update({ where: { id: existingCompliance.id }, data: { completedAt: null, stepsCompleted: 0, score: null } });
  }
  return NextResponse.json({ assignment: updated });
}
