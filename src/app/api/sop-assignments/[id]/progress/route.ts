import { NextRequest } from "next/server";
import { BAD_JSON, badJson } from "@/lib/http/json-body";
import { prisma } from "@/lib/prisma";
import { getSessionOrFail, getUserId, getOrgId, jsonError, jsonSuccess } from "@/lib/api-helpers";
import { triggerRecalculation } from "@/services/performanceScoreService";

/**
 * The checklist's steps as the SOP holds them NOW, counted as the assignment
 * route counts them when it assigns (sections[].steps). stepsTotal is that
 * count at assign time and is never refreshed when the SOP is edited, so a
 * step added later would be refused against it, and a checklist assigned
 * while empty would refuse every tick.
 */
function checklistStepCount(content: unknown): number {
  const sections = ((content as { sections?: unknown } | null)?.sections as Array<{ steps?: unknown[] } | null> | undefined) || [];
  return sections.reduce((sum, s) => sum + (Array.isArray(s?.steps) ? s.steps.length : 0), 0);
}

// PATCH: Update step completion progress
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { error, session } = await getSessionOrFail();
  if (error) return error;

  const { id } = await params;
  const userId = getUserId(session);

  const assignment = await prisma.sOPAssignment.findFirst({
    where: { id, userId, sop: { organizationId: getOrgId(session) } },
    include: { sop: { select: { content: true, sopType: true } } },
  });

  if (!assignment) return jsonError("Assignment not found", 404);
  if (assignment.status === "COMPLETED") return jsonError("Already completed");

  // Reference SOPs (WRITTEN / RECORDED) have no completion state — the
  // UI no longer calls this route for them, but guard the backend too so
  // stale clients or external callers can't push a rich-text guide into
  // a fake-completed state.
  if (assignment.sop.sopType !== "CHECKLIST") {
    return jsonError("Progress is only tracked for checklist SOPs", 400);
  }

  const body = await req.json().catch(() => BAD_JSON);

  if (body === BAD_JSON) return badJson();
  // Only real steps count toward completion: an index outside the checklist
  // would mark it COMPLETED (and write its compliance record) without one
  // real step ticked. A quiz score is never taken from this request; only
  // the one POST below grades and stores counts.
  const { stepIndex, completed } = body;
  const total = checklistStepCount(assignment.sop.content);
  const isStep = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) < total;
  if (stepIndex != null && !isStep(stepIndex)) return jsonError("That step is not part of this checklist", 400);

  // Get current progress
  const currentProgress = (assignment.progress as any) || { completedSteps: [] };
  let completedSteps: number[] = (currentProgress.completedSteps || []).filter(isStep);

  if (stepIndex != null) {
    if (completed) {
      if (!completedSteps.includes(stepIndex)) {
        completedSteps.push(stepIndex);
        completedSteps.sort((a, b) => a - b);
      }
    } else {
      completedSteps = completedSteps.filter((s) => s !== stepIndex);
    }
  }

  const stepsCompleted = completedSteps.length;
  const allDone = stepsCompleted >= total && total > 0;

  // Calculate score: (stepsCompleted / steps) * 100, adjusted by quiz if present
  let score: number | null = null;
  if (total > 0) {
    const completionPct = (stepsCompleted / total) * 100;
    if (currentProgress.quizScore != null) {
      // 70% completion + 30% quiz
      score = Math.round(completionPct * 0.7 + currentProgress.quizScore * 0.3);
    } else {
      score = Math.round(completionPct);
    }
  }

  const newProgress = {
    completedSteps,
    quizScore: currentProgress.quizScore ?? null,
  };

  const updated = await prisma.sOPAssignment.update({
    where: { id },
    data: {
      progress: newProgress,
      // Kept in step with the SOP as it is now (checklistStepCount).
      stepsTotal: total,
      stepsCompleted,
      score,
      status: allDone ? "COMPLETED" : stepsCompleted > 0 ? "IN_PROGRESS" : "ASSIGNED",
      completedAt: allDone ? new Date() : null,
    },
  });

  // If completed, also update/create the SOPCompliance record that the
  // dashboard / analytics / review surfaces aggregate. Keyed by
  // (sopId, userId) via find-then-write — the PK is a cuid, so the old
  // upsert-on-a-synthetic-id never matched and stacked a duplicate row
  // per completion.
  if (allDone) {
    const complianceData = {
      period: new Date().toISOString().slice(0, 7), // YYYY-MM
      stepsTotal: total,
      stepsCompleted,
      score,
      completedAt: new Date(),
    };
    const existingCompliance = await prisma.sOPCompliance.findFirst({
      where: { sopId: assignment.sopId, userId },
      select: { id: true },
    });
    if (existingCompliance) {
      await prisma.sOPCompliance.update({
        where: { id: existingCompliance.id },
        data: complianceData,
      });
    } else {
      await prisma.sOPCompliance.create({
        data: { sopId: assignment.sopId, userId, ...complianceData },
      });
    }
  }

  // Auto-recalculate performance score
  triggerRecalculation(userId, getOrgId(session));

  return jsonSuccess(updated);
}

// POST: Submit quiz answers
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { error, session } = await getSessionOrFail();
  if (error) return error;

  const { id } = await params;
  const userId = getUserId(session);

  const assignment = await prisma.sOPAssignment.findFirst({
    where: { id, userId, sop: { organizationId: getOrgId(session) } },
    include: { sop: { select: { content: true, sopType: true } } },
  });

  if (!assignment) return jsonError("Assignment not found", 404);

  const body = await req.json().catch(() => BAD_JSON);

  if (body === BAD_JSON) return badJson();
  const { answers } = body; // [{questionIndex, answer}]

  if (!answers || !Array.isArray(answers)) {
    return jsonError("answers array is required");
  }

  // Get quiz from SOP content
  const content = assignment.sop.content as any;
  const quiz = content?.quiz || [];

  if (quiz.length === 0) return jsonError("This SOP has no quiz");

  // Grade quiz. Only the first answer to each question is graded: the same
  // right answer sent a hundred times would score far past 100, and every
  // option sent for one question would always hit the right one.
  const seen = new Set<number>();
  const right = new Set<number>();
  answers.forEach((a: any) => {
    const qi = a?.questionIndex;
    if (!Number.isInteger(qi) || qi < 0 || qi >= quiz.length || seen.has(qi)) return;
    seen.add(qi);
    if (quiz[qi] && quiz[qi].correctAnswer === a.answer) right.add(qi);
  });
  const correct = right.size;

  const quizScore = Math.round((correct / quiz.length) * 100);

  // Update progress with quiz score. Only steps the checklist holds now
  // count, as in PATCH (a reference SOP has none, and scores on the quiz).
  const currentProgress = (assignment.progress as any) || { completedSteps: [] };
  const steps = assignment.sop.sopType === "CHECKLIST" ? checklistStepCount(content) : 0;
  const completedSteps = ((currentProgress.completedSteps || []) as unknown[]).filter((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < steps);
  const stepsCompleted = completedSteps.length;

  let score: number | null = null;
  if (steps > 0) {
    const completionPct = (stepsCompleted / steps) * 100;
    score = Math.round(completionPct * 0.7 + quizScore * 0.3);
  } else {
    score = quizScore;
  }

  const updated = await prisma.sOPAssignment.update({
    where: { id },
    data: {
      progress: { ...currentProgress, quizScore },
      score,
    },
  });

  return jsonSuccess({
    quizScore,
    correct,
    total: quiz.length,
    overallScore: score,
  });
}
