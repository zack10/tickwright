import { ChatMessage, ToolCall, ToolDefinition, ToolRequest, ToolTurn } from "../llm/types";
import { ToolOutcome } from "../sandbox/tools";

/**
 * The act → observe → decide loop: the model picks tools, sees their
 * results and decides the next step, until it calls `finish` or a budget
 * runs out. Model, tools and events are passed in, so the loop itself has
 * no I/O and can be tested with a scripted model.
 */

export interface AgentLoopBudget {
  maxSteps: number;
  /** Input + output tokens this loop may spend. */
  maxTokens: number;
  /** Epoch milliseconds after which no new model call starts. */
  deadline: number;
  /**
   * A lower limit for this attempt (its share of the budget). Reaching it
   * stops an attempt that has changed nothing; one with changes is told to
   * wrap up and gets `graceSteps` more steps in the same conversation, so a
   * nearly finished change is not restarted from scratch.
   */
  soft?: { maxTokens: number; deadline: number; graceSteps?: number };
}

export type AgentStopReason =
  | "done"
  | "blocked"
  | "max_steps"
  | "max_tokens"
  | "timeout"
  | "stuck"
  | "no_finish";

export interface AgentStep {
  step: number;
  text: string;
  toolCalls: Array<{ call: ToolCall; outcome: ToolOutcome }>;
  usage: { inputTokens: number; outputTokens: number };
}

export interface AgentLoopResult {
  stopReason: AgentStopReason;
  /** The agent's summary for done/blocked; what ran out otherwise. */
  summary: string;
  /** What finish said the change does not meet. */
  notMet?: string[];
  steps: number;
  usage: { inputTokens: number; outputTokens: number };
}

export interface AgentLoopDeps {
  generate: (request: ToolRequest) => Promise<ToolTurn>;
  runTool: (call: ToolCall) => Promise<ToolOutcome>;
  onStep?: (step: AgentStep) => Promise<void>;
  /** Whether the attempt has changed any files, asked at the soft limit. */
  hasChanges?: () => Promise<boolean>;
  now?: () => number;
}

// Replies without a tool call that are answered with a reminder before the
// loop gives up (models sometimes describe the fix instead of making it).
const MAX_NUDGES = 2;
const NUDGE =
  "Continue by calling a tool. When the change is complete, or the ticket cannot or should not be done, call finish.";

// Once this share of the step or token budget is used, the agent is told
// once, so a finished change is not lost to a budget stop.
const BUDGET_WARNING_SHARE = 0.8;
const budgetWarning = (used: string) =>
  `[Budget: ${used}. If the change is complete and its checks pass, call finish now; otherwise finish with what you have and say what is left.]`;

const DEFAULT_GRACE_STEPS = 3;
// A finish refused on the last step loses finished work (a09d14a8): answering it takes a run and a finish. Given once.
const STEPS_AFTER_REFUSAL = 2;
const refusedAtTheEnd = `[This was your last step. You have ${STEPS_AFTER_REFUSAL} more, only to answer this refusal: do what it asks, then call finish.]`;
const wrapUp = (steps: number) =>
  `[This attempt has used its share of the budget. You have ${steps} more steps: do not explore further. Run the checks on your change and call finish; if it is not complete, finish with what you have and say what is left.]`;

// At least the most recent KEEP_RECENT_RESULTS tool results are shown in
// full; older ones are shortened to a stub, and the model can call the tool
// again if it needs them. Shortening happens in batches of that size, not one
// result per step: between batches the conversation only grows at the end,
// so providers can serve the unchanged start from their prompt cache.
const KEEP_RECENT_RESULTS = 8;
const STUB_THRESHOLD_CHARS = 400;

// The same call made this many times with the same result is pointed out,
// since an agent repeating itself is stuck rather than making progress.
const REPEAT_WARNING_CALLS = 3;
const repeatWarning = (count: number) =>
  `[You have made this exact call ${count} times with the same result. Repeating it will not show anything new: use what you already have, or try a different approach.]`;

// An agent that asks again for results that were removed is working on more files than fit: from then on results
// go by their total size instead (b7a971ec: 401 of 401 repeated reads were of removed results). Other attempts keep
// the rule above, since keeping more for all of them cost real tickets 18-25% more (replay, 2027-01-02).
const WIDEN_AFTER_REREADS = 5;
const WIDE_MAX_CHARS = 200_000;
const WIDE_KEEP_CHARS = 100_000;

// Calls in a row that showed nothing the attempt had not seen: b7a971ec made 414 calls and no edit. No completed
// attempt of 5,708 made more than 10.
const IDLE_WARNING_CALLS = 10;
const IDLE_STOP_CALLS = 20;
const idleWarning = `[Your last ${IDLE_WARNING_CALLS} calls showed nothing you had not already seen. Make the edits you have worked out, or call finish; after ${IDLE_STOP_CALLS} such calls in a row this attempt ends.]`;

const callKey = (call: ToolCall) => {
  const sorted = Object.keys(call.arguments).sort().map((key) => [key, call.arguments[key]]);
  return `${call.name}:${JSON.stringify(sorted)}`;
};

interface SeenResult {
  output: string;
  /** Index in the conversation of the message holding the full output. */
  messageIndex: number;
  step: number;
  count: number;
}

/** How many of `total` tool results, oldest first, are shortened: whole batches once 2 x keepRecent have built up. */
const shortenedResults = (total: number, keepRecent: number) =>
  total < 2 * keepRecent ? 0 : Math.floor((total - keepRecent) / keepRecent) * keepRecent;

/**
 * How many of the oldest tool results go once those after the first `from` pass WIDE_MAX_CHARS: enough to get back
 * to WIDE_KEEP_CHARS, so the start of the conversation stays the same for many steps.
 */
const shortenedBySize = (sizes: number[], from: number) => {
  let shortened = from;
  let shown = 0;
  for (let index = from; index < sizes.length; index++) {
    shown += sizes[index];
    if (shown > WIDE_MAX_CHARS) while (shown > WIDE_KEEP_CHARS && shortened < index) shown -= sizes[shortened++];
  }
  return shortened;
};

/** Position of each tool result among the tool results, by message index. */
const toolPositions = (messages: ChatMessage[]) => {
  const positions = new Map<number, number>();
  messages.forEach((message, index) => {
    if (message.role === "tool") positions.set(index, positions.size);
  });
  return positions;
};

/**
 * Shortens old tool results so long runs fit the context window. Messages
 * are never removed: every tool call keeps its result, which all providers
 * require, and assistant turns keep their raw content for replay.
 */
export const compactMessages = (
  messages: ChatMessage[],
  keepRecent = KEEP_RECENT_RESULTS,
  shortened = shortenedResults(toolPositions(messages).size, keepRecent),
): ChatMessage[] => {
  const positions = toolPositions(messages);
  // One step can make more calls than are kept: its results have not been read yet.
  const lastTurn = messages.map((message) => message.role).lastIndexOf("assistant");
  return messages.map((message, index) => {
    const position = positions.get(index);
    if (message.role !== "tool" || index > lastTurn || position === undefined || position >= shortened || message.content.length <= STUB_THRESHOLD_CHARS)
      return message;
    const firstLine = message.content.split("\n", 1)[0].slice(0, 200);
    return {
      ...message,
      content: `${firstLine}\n[older ${message.name} output removed to save context (${message.content.length} characters); call the tool again if you need it]`,
    };
  });
};

/**
 * What one attempt may spend of what is left: every attempt but the last
 * gets `share` of it, so a first attempt that wanders still leaves a retry
 * room to work. What an attempt does not use stays for the next one.
 */
export const attemptAllowance = (left: number, attemptNumber: number, maxAttempts: number, share: number) =>
  attemptNumber >= maxAttempts ? left : Math.floor(left * share);

/**
 * What a plan or a review may spend of the run's tokens that are left: half, or `least` when half is less. Its steps
 * end it, never a fixed number of tokens: every step sends the project's instructions again, so a fixed 80,000 left a
 * planner two steps to read in and it submitted an empty plan (4bb66909, row 141).
 */
export const readingAllowance = (left: number, least: number) => Math.max(Math.min(least, left), Math.floor(left / 2));

const MAX_LOG_CHARS = 8000;
const LOG_TEXT_CHARS = 300;
const LOG_INPUT_CHARS = 200;
const LOG_OUTPUT_CHARS = 400;
const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more characters)`;

/**
 * A short account of what an attempt did, step by step, for the analysis
 * that guides the next attempt. When it is too long, the earliest steps
 * are left out: how the attempt ended matters most.
 */
export const describeAttempt = (steps: AgentStep[], maxChars = MAX_LOG_CHARS) => {
  const entries = steps.map((step) => {
    const lines = [`Step ${step.step}:${step.text.trim() ? ` ${clip(step.text.trim(), LOG_TEXT_CHARS)}` : ""}`];
    for (const { call, outcome } of step.toolCalls)
      lines.push(
        `  ${call.name} ${clip(JSON.stringify(call.arguments), LOG_INPUT_CHARS)} -> ${outcome.status}: ${clip(outcome.output.trim(), LOG_OUTPUT_CHARS)}`,
      );
    return lines.join("\n");
  });
  const kept: string[] = [];
  let length = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    if (length + entries[index].length > maxChars) {
      kept.unshift(`(${index + 1} earlier steps left out)`);
      break;
    }
    kept.unshift(entries[index]);
    length += entries[index].length + 1;
  }
  return kept.join("\n");
};

export const runAgentLoop = async (
  input: {
    system: string;
    task: string;
    tools: ToolDefinition[];
    budget: AgentLoopBudget;
    /** Replaces the reminders that name finish, for a loop that ends with another tool. */
    reminders?: { nudge: string; budgetWarning: (used: string) => string };
    /**
     * The only tools offered on the last step, or once the token warning
     * share is used, so the loop ends with an answer instead of running out.
     */
    finalTools?: ToolDefinition[];
    /** Tool results shown in full; older ones are shortened (see compactMessages). */
    keepRecentResults?: number;
  },
  deps: AgentLoopDeps,
): Promise<AgentLoopResult> => {
  const now = deps.now ?? Date.now;
  const { budget } = input;
  const keepRecent = input.keepRecentResults ?? KEEP_RECENT_RESULTS;
  const messages: ChatMessage[] = [{ role: "user", content: input.task }];
  const usage = { inputTokens: 0, outputTokens: 0 };
  // The last call's tokens: the next one costs at least as much, since the
  // conversation only grows.
  let lastStepTokens = 0;
  let steps = 0;
  let nudges = 0;
  let warned = false;
  const seen = new Map<string, SeenResult>();
  const results = new Set<string>();
  let idleCalls = 0;
  let rereads = 0;
  // The oldest results already shortened. It never goes down, so the start of the conversation stays the same.
  let shortened = 0;
  /** What is shortened once `next`, a result not in the conversation yet, is added. Never more than by count alone. */
  const shortenedWith = (next?: string) => {
    const sizes = messages.filter((message) => message.role === "tool").map((message) => message.content.length);
    if (next !== undefined) sizes.push(next.length);
    const byCount = shortenedResults(sizes.length, keepRecent);
    return Math.max(shortened, rereads < WIDEN_AFTER_REREADS ? byCount : Math.min(byCount, shortenedBySize(sizes, shortened)));
  };
  // Whether the result at `index` will still be shown in full once `next` is added.
  const stillShownInFull = (index: number, next: string) =>
    messages[index].content.length <= STUB_THRESHOLD_CHARS || (toolPositions(messages).get(index) ?? 0) >= shortenedWith(next);
  // A result identical to one the model can still see in full is replaced
  // by a short note (a file it reads again unchanged, a check that fails
  // the same way). Once the earlier copy would be shortened, the full
  // output is sent again, as compactMessages promises.
  const repeatAware = (call: ToolCall, output: string): string => {
    const key = callKey(call);
    const previous = seen.get(key);
    const index = messages.length;
    if (!previous || previous.output !== output) {
      seen.set(key, { output, messageIndex: index, step: steps, count: 1 });
      return output;
    }
    previous.count++;
    const warning = previous.count >= REPEAT_WARNING_CALLS ? `\n${repeatWarning(previous.count)}` : "";
    if (stillShownInFull(previous.messageIndex, output))
      return `[Same result as your identical ${call.name} call at step ${previous.step}, which is shown above; nothing has changed since.]${warning}`;
    rereads++;
    previous.messageIndex = index;
    previous.step = steps;
    // Not "use what you already have": that copy was removed.
    return warning ? `${output}\n\n[This result was removed to save context and is shown again. It has not changed.]` : output;
  };
  const result = (stopReason: AgentStopReason, summary: string): AgentLoopResult => ({
    stopReason,
    summary,
    steps,
    usage: { ...usage },
  });

  // What the agent is warned against: its share when it has one.
  const limitTokens = budget.soft ? Math.min(budget.soft.maxTokens, budget.maxTokens) : budget.maxTokens;
  // Steps left after the soft limit was reached; undefined before that.
  let graceLeft: number | undefined;
  let softStop: { reason: "max_tokens" | "timeout"; summary: string } | undefined;
  // One more final-only call, past the step and token budgets, when a final call did not end the loop:
  // a tool it did not offer (deepseek-flash read files instead of submit_plan: e8528e7b), or a refused one
  // (`"question": 0` lost a whole plan: e7c759ab, row 83).
  let finalRetry: "pending" | "used" | undefined;
  let finishRefused = false;
  // Steps past the attempt's share or its step limit, never past the run's tokens or time.
  let extraSteps: number | undefined;

  for (; ;) {
    // Budgets are checked before each model call, so a call that is
    // started always gets to finish and record its tool results.
    const retrying = finalRetry === "pending";
    if (retrying) finalRetry = "used";
    const stepsSpent = steps >= budget.maxSteps || (graceLeft !== undefined && graceLeft <= 0);
    if (stepsSpent && finishRefused && extraSteps === undefined) {
      extraSteps = STEPS_AFTER_REFUSAL;
      messages[messages.length - 1].content += `\n\n${refusedAtTheEnd}`;
    }
    const extra = stepsSpent && (extraSteps ?? 0) > 0;
    if (extra) extraSteps!--;
    if (!retrying && !extra && steps >= budget.maxSteps)
      return result("max_steps", `Stopped after ${budget.maxSteps} steps without calling finish.`);
    if (!retrying && usage.inputTokens + usage.outputTokens >= budget.maxTokens)
      return result("max_tokens", `Stopped after using ${usage.inputTokens + usage.outputTokens} of ${budget.maxTokens} tokens.`);
    if (now() >= budget.deadline)
      return result("timeout", "Stopped: the execution's time budget ran out.");

    if (budget.soft && graceLeft === undefined) {
      const tokens = usage.inputTokens + usage.outputTokens;
      if (tokens >= budget.soft.maxTokens)
        softStop = { reason: "max_tokens", summary: `Stopped after using ${tokens} of this attempt's ${budget.soft.maxTokens} tokens.` };
      else if (now() >= budget.soft.deadline)
        softStop = { reason: "timeout", summary: "Stopped: this attempt's share of the time budget ran out." };
      if (softStop) {
        if (!(await deps.hasChanges?.())) return result(softStop.reason, softStop.summary);
        graceLeft = budget.soft.graceSteps ?? DEFAULT_GRACE_STEPS;
        // Tool results end every step but a nudged one, which ends with the nudge.
        const last = messages[messages.length - 1];
        if (last.role === "tool" || last.role === "user") last.content += `\n\n${wrapUp(graceLeft)}`;
        else messages.push({ role: "user", content: wrapUp(graceLeft) });
      }
    }
    if (softStop && graceLeft !== undefined) {
      if (graceLeft <= 0 && !extra)
        return result(softStop.reason, `${softStop.summary} The ${budget.soft?.graceSteps ?? DEFAULT_GRACE_STEPS} wrap-up steps ended without finish.`);
      graceLeft--;
    }

    steps++;
    const used = usage.inputTokens + usage.outputTokens;
    // Also the last call when this one and the next would not both fit.
    const lastCall =
      retrying ||
      steps >= budget.maxSteps ||
      used >= budget.maxTokens * BUDGET_WARNING_SHARE ||
      used + 2 * lastStepTokens > budget.maxTokens;
    const finalOnly = lastCall ? input.finalTools : undefined;
    shortened = shortenedWith();
    const turn = await deps.generate({
      system: input.system,
      messages: compactMessages(messages, keepRecent, shortened),
      tools: finalOnly ?? input.tools,
    });
    usage.inputTokens += turn.usage?.inputTokens ?? 0;
    usage.outputTokens += turn.usage?.outputTokens ?? 0;
    lastStepTokens = (turn.usage?.inputTokens ?? 0) + (turn.usage?.outputTokens ?? 0);
    messages.push(turn.message);
    finishRefused = false;
    const stepUsage = { inputTokens: turn.usage?.inputTokens ?? 0, outputTokens: turn.usage?.outputTokens ?? 0 };

    if (turn.toolCalls.length === 0) {
      await deps.onStep?.({ step: steps, text: turn.text, toolCalls: [], usage: stepUsage });
      if (nudges >= MAX_NUDGES)
        return result("no_finish", "The agent stopped calling tools without calling finish.");
      nudges++;
      messages.push({ role: "user", content: input.reminders?.nudge ?? NUDGE });
      continue;
    }

    const ran: AgentStep["toolCalls"] = [];
    let finish: ToolOutcome["finish"];
    for (const call of turn.toolCalls) {
      const offered = !finalOnly || finalOnly.some((tool) => tool.name === call.name);
      const outcome: ToolOutcome = offered
        ? await deps.runTool(call)
        : { status: "DENIED", output: `Not run: only ${finalOnly?.map((tool) => tool.name).join(", ")} can be called now. Call it with what you have found.` };
      ran.push({ call, outcome });
      if (outcome.finish) {
        // Calls after finish in the same turn are not run.
        finish = outcome.finish;
        break;
      }
      messages.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: repeatAware(call, outcome.output),
        isError: outcome.status !== "COMPLETED",
      });
      const shown = `${callKey(call)}\n${outcome.output}`;
      idleCalls = results.has(shown) ? idleCalls + 1 : 0;
      results.add(shown);
      // A planner or reviewer ends with an answer at its last step instead.
      if (idleCalls === IDLE_WARNING_CALLS && !input.finalTools) messages[messages.length - 1].content += `\n\n${idleWarning}`;
    }
    await deps.onStep?.({ step: steps, text: turn.text, toolCalls: ran, usage: stepUsage });
    if (finish) return { ...result(finish.status, finish.summary), notMet: finish.notMet };
    if (idleCalls >= IDLE_STOP_CALLS && !input.finalTools)
      return result("stuck", `Stopped after ${idleCalls} calls in a row that showed nothing new.`);
    finishRefused = ran[ran.length - 1]?.call.name === "finish";
    // The refusal or the "not run" note is the last tool result, so the retry can read it.
    if (finalOnly && !finalRetry) finalRetry = "pending";

    // The warning goes into the last tool result: a separate user message
    // after tool results is not accepted by every provider.
    const tokens = usage.inputTokens + usage.outputTokens;
    if (!warned && graceLeft === undefined && (steps >= budget.maxSteps * BUDGET_WARNING_SHARE || tokens >= limitTokens * BUDGET_WARNING_SHARE)) {
      warned = true;
      const last = messages[messages.length - 1];
      if (last.role === "tool")
        last.content += `\n\n${(input.reminders?.budgetWarning ?? budgetWarning)(`${steps} of ${budget.maxSteps} steps and ${tokens} of ${limitTokens} tokens used`)}`;
    }
  }
};
