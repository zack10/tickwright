import { RenderedPrompt } from "../../prompts";
import { ToolRequest, ToolTurn } from "../llm/types";
import { REVIEW_TOOLS, ReviewVerdict, ToolContext } from "../sandbox/tools";
import { ToolCallRecorder, runRecordedTool } from "../sandbox/toolRunner";
import { AgentStep, runAgentLoop } from "./agentLoop";

const REVIEW_MAX_STEPS = 15;
// What a review gets in a run with few tokens left (readingAllowance); as a fixed cap it ended 13 reviews without a verdict.
export const REVIEW_LEAST_TOKENS = 40_000;
// Reviews are short: keep every read in full so files are not read twice.
const REVIEW_KEEP_RESULTS = REVIEW_MAX_STEPS;
const VERDICT_TOOL = REVIEW_TOOLS.filter((tool) => tool.name === "verdict");
const REVIEW_REMINDERS = {
  nudge: "Continue by calling a tool. When you have decided, call verdict.",
  budgetWarning: (used: string) =>
    `[Budget: ${used}. Call verdict now with what you have found; without a verdict the change is rejected.]`,
};

/**
 * A short read-only agent loop over the changed repository that ends with
 * the verdict tool. It fails closed: no verdict is a rejection.
 */
export const runReviewer = async (
  ctx: ToolContext,
  prompt: RenderedPrompt,
  deps: {
    generate: (request: ToolRequest) => Promise<ToolTurn>;
    recorder: ToolCallRecorder;
    maxTokens: number;
    deadline: number;
    onStep?: (step: AgentStep) => Promise<void>;
  },
): Promise<ReviewVerdict> => {
  let verdict: ReviewVerdict | undefined;
  const outcome = await runAgentLoop(
    {
      system: prompt.system,
      task: prompt.user,
      tools: REVIEW_TOOLS,
      budget: { maxSteps: REVIEW_MAX_STEPS, maxTokens: deps.maxTokens, deadline: deps.deadline },
      reminders: REVIEW_REMINDERS,
      finalTools: VERDICT_TOOL,
      keepRecentResults: REVIEW_KEEP_RESULTS,
    },
    {
      generate: deps.generate,
      runTool: async (call) => {
        const result = await runRecordedTool(ctx, call, deps.recorder, REVIEW_TOOLS);
        verdict ??= result.verdict;
        return result;
      },
      onStep: deps.onStep,
    },
  );
  return (
    verdict ?? {
      approved: false,
      issues: [`The reviewer did not reach a verdict: ${outcome.summary}`],
      summary: outcome.summary,
    }
  );
};


/**
 * What follows a review. The reviewer advises; a person decides: objections
 * go to the next attempt, and once attempts run out the verified change goes
 * to publish approval with them attached instead of being thrown away.
 * `testsSentBack`: an earlier review of this run already sent the change back over tests. Tests alone do so once:
 * each review of c622e020 named other missing ones, and the third attempt changed no code (row 140).
 */
export const reviewOutcome = (review: ReviewVerdict, canRetry: boolean, testsSentBack = false) => {
  const suggestions = review.suggestions ?? [];
  if (review.approved) return { route: "artifact" as const, reviewSuggestions: suggestions, reviewObjections: [] as string[] };
  // A rejection with no issue listed still needs feedback.
  const issues = review.issues.length ? review.issues : [review.summary];
  // 10c proof: seven attempts rejected only over tests restarted from the unmodified code, and the missing case moved (row 85).
  const keepChanges = review.testsOnly === true;
  const lastFailure = keepChanges
    ? `The reviewer found nothing wrong with the code; only the tests fall short:\n${issues.join("\n")}`
    : issues.join("\n");
  return canRetry && !(testsSentBack && review.nothingBesidesTests)
    ? { route: "retry" as const, lastFailure, requestedTests: review.missingTests ?? [], keepChanges }
    : { route: "artifact" as const, reviewSuggestions: suggestions, reviewObjections: issues };
};
