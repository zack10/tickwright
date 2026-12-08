// What the web page reads about runs. Read-only: nothing here changes an execution.
import { promises as fs } from "node:fs";
import prisma from "../db";
import { OUTCOME_EVENT } from "./pullRequestOutcomes";

/** An edit_file call can carry a whole file; a run has hundreds of calls and the page reads them again and again. */
const MAX_INPUT_CHARS = 10_000;
const MAX_DIFF_CHARS = 500_000;

const capStrings = (value: unknown): unknown => {
  if (typeof value === "string")
    return value.length > MAX_INPUT_CHARS ? `${value.slice(0, MAX_INPUT_CHARS)}\n[cut: ${value.length} characters]` : value;
  if (Array.isArray(value)) return value.map(capStrings);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, capStrings(item)]));
  return value;
};

/** Each run with what became of its pull request, or null. A follow-up round shares its root's, which records it. */
export const withOutcomes = async <T extends { id: string; parentExecutionId: string | null }>(executions: T[]) => {
  const root = (execution: T) => execution.parentExecutionId ?? execution.id;
  const events = await prisma.executionEvent.findMany({
    where: { type: OUTCOME_EVENT, executionId: { in: [...new Set(executions.map(root))] } },
    select: { executionId: true, payload: true },
  });
  const outcomes = new Map(
    events.map(({ executionId, payload }) => {
      const { state, mergedAsWritten } = payload as { state: string; mergedAsWritten: boolean | null };
      return [executionId, { state, mergedAsWritten }];
    }),
  );
  return executions.map((execution) => ({ ...execution, outcome: outcomes.get(root(execution)) ?? null }));
};

/** Every tool call of an execution's attempts, oldest first. Through the plan: an attempt has no execution id. */
export const toolCallsOf = async (executionId: string) => {
  const calls = await prisma.toolCall.findMany({
    where: { attempt: { planTask: { plan: { executionId } } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      attemptId: true,
      name: true,
      status: true,
      input: true,
      output: true,
      createdAt: true,
      completedAt: true,
      attempt: { select: { number: true } },
    },
  });
  return calls.map(({ attempt, input, output, ...call }) => {
    const stored = (output ?? {}) as { text?: string; truncated?: boolean };
    return {
      ...call,
      attemptNumber: attempt.number,
      input: capStrings(input),
      output: stored.text ?? null,
      truncated: stored.truncated ?? false,
    };
  });
};

/** The text of the execution's latest diff, or null when it made none or its file is gone. */
export const latestDiffOf = async (executionId: string) => {
  const artifact = await prisma.artifact.findFirst({
    where: { executionId, type: "DIFF" },
    orderBy: { createdAt: "desc" },
  });
  if (!artifact) return { diff: null, truncated: false };
  const text = await fs.readFile(artifact.storagePath, "utf8").catch(() => null);
  return { diff: text?.slice(0, MAX_DIFF_CHARS) ?? null, truncated: (text?.length ?? 0) > MAX_DIFF_CHARS };
};
