import { NextRequest } from "next/server";
import { BAD_JSON, badJson } from "@/lib/http/json-body";
import { prisma } from "@/lib/prisma";
import { getSessionOrFail, getUserId, getOrgId, jsonError, jsonSuccess } from "@/lib/api-helpers";
import { triggerRecalculation } from "@/services/performanceScoreService";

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
  // real step ticked. No client sends a quiz score and there is no graded
  // quiz, so a score from the request is never trusted; one already stored
  // still counts below.
  const { stepIndex, completed } = body;
  const total = assignment.stepsTotal;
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
  const allDone = stepsCompleted >= assignment.stepsTotal && assignment.stepsTotal > 0;

  // Calculate score: (stepsCompleted / stepsTotal) * 100, adjusted by quiz if present
  let score: number | null = null;
  if (assignment.stepsTotal > 0) {
    const completionPct = (stepsCompleted / assignment.stepsTotal) * 100;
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
      stepsTotal: assignment.stepsTotal,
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
    include: { sop: { select: { content: true } } },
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

  // Grade quiz
  let correct = 0;
  answers.forEach((a: any) => {
    const question = quiz[a.questionIndex];
    if (question && question.correctAnswer === a.answer) {
      correct++;
    }
  });

  const quizScore = Math.round((correct / quiz.length) * 100);

  // Update progress with quiz score
  const currentProgress = (assignment.progress as any) || { completedSteps: [] };
  const completedSteps = currentProgress.completedSteps || [];
  const stepsCompleted = completedSteps.length;

  let score: number | null = null;
  if (assignment.stepsTotal > 0) {
    const completionPct = (stepsCompleted / assignment.stepsTotal) * 100;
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
