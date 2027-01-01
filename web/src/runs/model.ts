// Turns what the API stores into what the screens show. Nothing here claims more than the records say.
import type { RunModels } from "../shared/api";

/** What became of a run's pull request. `mergedAsWritten` is null when it could not be told. */
export interface Outcome {
  state: string;
  mergedAsWritten: boolean | null;
}

export interface RunRow {
  id: string;
  workItemId: string;
  status: string;
  ticketTitle: string | null;
  workItem?: { title: string; _count?: { executions: number } } | null;
  outcome?: Outcome | null;
  repository?: { owner: string; name: string } | null;
  parentExecutionId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Its next step has not started because its project's monthly tokens are used up. */
  waitsForAllowance?: boolean;
}

export interface RunEvent {
  sequence: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface Run extends RunRow {
  lastError: string | null;
  branchName: string | null;
  /** From a ticket label the ticket source maps to a kind of task; null when none did. */
  taskType: string | null;
  events: RunEvent[];
  plans: Array<{ version: number; snapshotHash: string; summary: string; acceptanceCriteria: unknown; tasks: Array<{ expectedOutput?: unknown; attempts: Array<{ id: string; error: string | null }> }> }>;
  approvals: Array<{ type: string; status: string; snapshotHash: string; actor: string | null; comment: string | null; requestedAt: string; decidedAt: string | null }>;
  artifacts: Array<{ type: string; storagePath: string }>;
  usage: Array<{ model: string; calls: number; inputTokens: number; cachedInputTokens: number; outputTokens: number }>;
  projectId: string;
  repositoryId: string;
  /** The models a person chose for this run; a step without one uses the project's. */
  models: RunModels | null;
  /** Per step: the model it would use now, the run's own one, and what was used; "setup" is work that belongs to no step. */
  steps: Array<{ step: string; now: ModelRef | null; chosen: ModelRef | null; used: Array<ModelRef & { tokens: number; cost: number | null }> }>;
}
type ModelRef = { provider: string; model: string };

export interface ToolCall {
  id: string;
  attemptId: string;
  name: string;
  status: string;
  input: Record<string, unknown> | null;
  output: string | null;
  truncated: boolean;
  createdAt: string;
}

export type Tone = "ok" | "warn" | "danger" | "accent" | "muted";
export type Group = "running" | "waiting" | "blocked" | "done" | "canceled";

const STATUSES: Record<string, [string, Group, Tone]> = {
  INGESTED: ["Picked up", "running", "muted"],
  PLANNING: ["Planning", "running", "accent"],
  AWAITING_PLAN_APPROVAL: ["Plan waiting for you", "waiting", "warn"],
  QUEUED: ["Queued", "running", "muted"],
  RUNNING: ["Agent working", "running", "accent"],
  VERIFYING: ["Verifying", "running", "accent"],
  AWAITING_PUBLISH_APPROVAL: ["Change waiting for you", "waiting", "warn"],
  PUBLISHING: ["Publishing", "running", "accent"],
  COMPLETED: ["Done", "done", "ok"],
  BLOCKED: ["Blocked", "blocked", "danger"],
  FAILED: ["Failed", "blocked", "danger"],
  CANCELED: ["Canceled", "canceled", "muted"],
};

export const statusInfo = (status: string) => {
  const [label, group, tone] = STATUSES[status] ?? [status, "running", "muted"];
  return { label, group, tone };
};

/** A run's status, or that it waits for its project's monthly tokens. */
export const rowStatus = (run: Pick<RunRow, "status" | "waitsForAllowance">) => {
  const info = statusInfo(run.status);
  return run.waitsForAllowance && !hasEnded(run.status) ? { ...info, label: "Waits for the allowance", tone: "warn" as Tone } : info;
};

/** MAX_ATTEMPTS in src/services/agentGraph/executionGraph.ts. */
export const MAX_ATTEMPTS = 3;

// What an attempt records while the agent still works on it; anything else means its change is being checked.
const AGENT_AT_WORK = new Set(["GRAPH_AGENT_STEP", "GRAPH_STEP_PROGRESS", "GRAPH_RESUMED"]);

/** The run's status with its attempt. The stored status stays VERIFYING through later attempts, so the events say when the agent works again. */
export const runStatus = (run: Pick<Run, "status" | "events" | "waitsForAllowance">) => {
  const info = rowStatus(run);
  if (run.status !== "RUNNING" && run.status !== "VERIFYING") return info;
  const events = [...run.events].sort((a, b) => a.sequence - b.sequence);
  const types = events.map((event) => event.type);
  const from = types.lastIndexOf("GRAPH_ATTEMPT_STARTED");
  // Before the first attempt, or before the first one after a rejected change, there is none to name.
  if (from <= types.lastIndexOf("CHANGE_REVISION_REQUESTED")) return info;
  const working = types.slice(from + 1).every((type) => AGENT_AT_WORK.has(type));
  return { ...info, label: `${working ? statusInfo("RUNNING").label : info.label}, attempt ${Number(events[from].payload.attemptNumber)} of ${MAX_ATTEMPTS}` };
};

export const hasEnded = (status: string) => ["COMPLETED", "BLOCKED", "FAILED", "CANCELED"].includes(status);

/** Whether the server would retry this run: the ticket's newest one, not a follow-up round, that failed or was blocked. One a person stopped has ended. */
export const canRetry = (run: RunRow, ofTicket: RunRow[]) =>
  ["FAILED", "BLOCKED"].includes(run.status) && !run.parentExecutionId && ofTicket.length > 0 && ofTicket.every((other) => other.id === run.id || other.parentExecutionId || other.createdAt <= run.createdAt);

export const titleOf = (run: RunRow) => run.ticketTitle || run.workItem?.title || "(no title)";
export const repositoryOf = (run: RunRow) => (run.repository ? `${run.repository.owner}/${run.repository.name}` : "");

/**
 * One entry per ticket, newest activity first, each with its runs newest first. The run that speaks for the
 * ticket is one waiting for a person, else one still going, else the newest.
 */
export const byTicket = (runs: RunRow[]) => {
  const tickets = new Map<string, RunRow[]>();
  for (const run of [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)))
    tickets.set(run.workItemId, [...(tickets.get(run.workItemId) ?? []), run]);
  return [...tickets.values()].map((all) => {
    const inGroup = (group: Group) => all.find((run) => statusInfo(run.status).group === group);
    return {
      lead: inGroup("waiting") ?? inGroup("running") ?? all[0],
      runs: all,
      outcome: all.find((run) => run.outcome)?.outcome ?? null,
      total: Math.max(all.length, all.find((run) => run.workItem?._count)?.workItem?._count?.executions ?? 0),
    };
  });
};

export const outcomeInfo = ({ state, mergedAsWritten }: Outcome): { label: string; tone: Tone } =>
  state === "MERGED"
    ? { label: mergedAsWritten === null ? "Merged" : mergedAsWritten ? "Merged unchanged" : "Merged after edits", tone: "ok" }
    : { label: "Closed, not merged", tone: "muted" };

export const ago = (iso: string, now = Date.now()) => {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} d`;
};

const TITLES: Record<string, string> = {
  EXECUTION_CREATED: "Ticket picked up",
  GRAPH_TICKET_TRIAGED: "Triage",
  PLAN_REQUIREMENTS_LISTED: "Requirements listed",
  PLAN_WRITTEN: "Plan written",
  PLAN_SUBMITTED: "Plan submitted",
  PLAN_REVISION_REQUESTED: "Changes to the plan asked for",
  GRAPH_CONTEXT_LOADED: "Load context",
  GRAPH_TOOLCHAIN_RESOLVED: "Resolve the environment",
  GRAPH_ENVIRONMENT_BUILT: "Build the environment",
  GRAPH_ENVIRONMENT_DISCOVERED: "Discover the environment",
  GRAPH_SETUP_FALLBACK: "Setup fell back",
  GRAPH_DEPENDENCIES_INSTALLED: "Install the approved dependency lines",
  GRAPH_REPOSITORY_INSPECTED: "Inspect repository",
  GRAPH_BASELINE_CHECKED: "Checks before the change",
  GRAPH_INTERNAL_PLAN_CREATED: "Internal plan",
  GRAPH_AGENT_FINISHED: "Agent finished",
  GRAPH_OUTPUT_REJECTED: "Agent output rejected",
  GRAPH_POLICY_PASSED: "Check policy on the diff",
  GRAPH_POLICY_FAILED: "Check policy on the diff",
  GRAPH_VERIFICATION_PASSED: "Verify in a new container",
  GRAPH_VERIFICATION_FAILED: "Verify in a new container",
  GRAPH_FAILURE_ANALYZED: "Analyse the failure",
  GRAPH_DIFF_REVIEW_PASSED: "Review the diff",
  GRAPH_DIFF_REVIEW_FAILED: "Review the diff",
  GRAPH_DIFF_ARTIFACT_CREATED: "Change ready",
  GRAPH_BLOCKED: "Blocked",
  GRAPH_RESUMED: "Resumed",
  EXECUTION_FAILED: "Failed",
  EXECUTION_CANCELED: "Canceled",
  PUBLISHED: "Draft pull request opened",
  PULL_REQUEST_OUTCOME: "Pull request outcome",
  PULL_REQUEST_OUTCOME_REOPENED: "Outcome read again",
  PULL_REQUEST_REOPENED: "Pull request reopened",
  TICKET_CLOSED: "Issue closed",
  TICKET_STILL_OPEN: "Issue still open after the merge",
  PULL_REQUEST_CONFLICT: "Conflict with the target branch",
  PLAN_APPROVED: "Plan approved",
  PLAN_REJECTED: "Plan rejected",
  PUBLISH_APPROVED: "Change approved",
  PUBLISH_REJECTED: "Change rejected",
  CHANGE_REVISION_REQUESTED: "Changes to the change asked for",
  EXECUTION_RETRIED: "Tried again",
  FOLLOW_UP_CREATED: "Follow-up round created",
  FOLLOW_UP_STARTED: "Follow-up round started",
  FOLLOW_UP_FAILED_FEEDBACK: "Feedback handed back",
  FOLLOW_UP_LIMIT_REACHED: "Round limit reached",
  GRAPH_FEEDBACK_ANSWERED: "Feedback answered",
  GRAPH_FINDINGS_ANSWERED: "Findings answered",
  GRAPH_FINDING_TESTS_UNPROVEN: "Finding tests did not prove the fix",
  GRAPH_TEST_CHANGE_UNPROVEN: "Changed tests did not fail on the old code",
  GRAPH_RECORDED_TESTS_UNPROVEN: "Not shown that the old behaviour stayed the same",
  TICKET_EDITED_DURING_CHANGE: "Ticket edited while the change was being built",
  TICKET_EDITED_AFTER_PULL_REQUEST: "Ticket edited after the pull request opened",
};

const SETUP = new Set(["GRAPH_TOOLCHAIN_RESOLVED", "GRAPH_ENVIRONMENT_DISCOVERED", "GRAPH_SETUP_FALLBACK", "GRAPH_DEPENDENCIES_INSTALLED", "GRAPH_CONTEXT_LOADED"]);

// Counted or folded into another step, not listed one by one.
const FOLDED = new Set(["GRAPH_AGENT_STEP", "GRAPH_REVIEW_STEP", "PLAN_STEP", "GRAPH_STEP_PROGRESS", "GRAPH_ATTEMPT_STARTED"]);
// Kept for whoever debugs a run, behind "Technical details": ids, hashes and what the run was started with.
const TECHNICAL = /(Id|Ids|Sha|Hash|Version|Versions)$|^(usage|sha256|attemptNumber|attemptBudget|agentMode|environmentSnapshot)$/;

const text = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.join("\n");
  return JSON.stringify(value, null, 1);
};

/** A stored field's name in words: "filesToEdit" is "files to edit". */
export const wordsOf = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

export const isEmpty = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);

/** The value inside a field stored as JSON text (the internal plan, the guidance after a failure); anything else as it is. */
export const unpacked = (value: unknown): unknown => {
  if (typeof value !== "string" || !/^\s*[{[]/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

export interface Fact {
  name: string;
  value: unknown;
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const LONG_LIST = 5;

/** What one table of names and values can hold, a field with fields of its own as a group of rows; records and long lists stand alone. */
export const layOut = (facts: Fact[]) => {
  const alone = (value: unknown) => Array.isArray(value) && (value.length > LONG_LIST || value.some(isObject));
  const groups: Array<{ title: string; rows: Fact[] }> = [];
  const apart: Fact[] = [];
  const place = (title: string, fields: Fact[]) => {
    const rows = fields.filter((field) => !alone(field.value) && !(title === "" && isObject(field.value)));
    if (rows.length) groups.push({ title, rows });
    apart.push(...fields.filter((field) => alone(field.value)));
  };
  place("", facts);
  for (const fact of facts) if (isObject(fact.value)) place(fact.name, Object.entries(fact.value).map(([key, value]) => ({ name: wordsOf(key), value })));
  return { groups, apart };
};

const factsWhere = (payload: Record<string, unknown> = {}, technical: boolean): Fact[] =>
  Object.entries(payload)
    .filter(([key, value]) => TECHNICAL.test(key) === technical && !isEmpty(value))
    .map(([key, value]) => ({ name: wordsOf(key), value: unpacked(value) }));

/** An event's own fields, so nothing is lost for an event this page does not know. */
export const factsOf = (payload?: Record<string, unknown>) => factsWhere(payload, false);

export interface Step {
  id: string;
  label: string;
  status: string;
  tone: Tone;
  at: string;
  facts: Fact[];
  /** Ids, hashes and versions, shown only when asked for. */
  technical: Fact[];
  /** The plan this step wrote or handed to the agent. */
  plan?: PlanVersion;
  review?: Review;
  calls?: ToolCall[];
}

export interface StepGroup {
  id: string;
  name: string;
  attempt?: number;
  steps: Step[];
}

const stepOf = (event: RunEvent): Step => {
  const declined = event.payload.decision === "decline";
  const failed = /_FAILED$|_BLOCKED$|_OUTPUT_REJECTED$/.test(event.type);
  const passed = /_PASSED$/.test(event.type);
  return {
    id: String(event.sequence),
    label: TITLES[event.type] ?? event.type,
    status: declined ? "Declined" : failed && event.type !== "GRAPH_BLOCKED" ? "Failed" : passed ? "Passed" : "",
    tone: failed || declined || event.type === "PUBLISH_REJECTED" || event.type === "PLAN_REJECTED" ? "danger" : passed ? "ok" : "muted",
    at: event.createdAt,
    facts: factsOf(event.payload),
    technical: factsWhere(event.payload, true),
  };
};

const REVIEW_QUESTIONS: Record<string, string> = {
  casesCovered: "Does a test reach every case the ticket or plan names?",
  exampleWorks: "Do the ticket's own examples work?",
  newCodeCalled: "Is the new code called?",
  sourceChanged: "Did the source change?",
  testsCallExistingCode: "Do the tests call the project's own code?",
};

/** What the reviewer said: its answer to each question, the cases without a test, and what it objected to beyond those answers. */
export const reviewOf = (payload: Record<string, unknown>, calls: ToolCall[] = []) => {
  const lines = (value: unknown) => (Array.isArray(value) ? value.map(text) : []);
  const issues = lines(payload.issues);
  const checks = Object.entries((payload.checks ?? {}) as Record<string, { answer?: unknown; evidence?: unknown } | null>).map(([key, check]) => {
    const answer = String(check?.answer ?? "");
    const evidence = String(check?.evidence ?? "");
    // An objection made from an answer ends with that answer's evidence.
    const objected = evidence !== "" && issues.some((issue) => issue.endsWith(evidence));
    return { question: REVIEW_QUESTIONS[key] ?? wordsOf(key), answer, evidence, objected, tone: (objected ? "danger" : answer === "yes" ? "ok" : "muted") as Tone };
  });
  const verdict = calls.filter((call) => call.name === "verdict" && call.status === "COMPLETED").pop()?.input;
  const missing = Array.isArray(verdict?.missingTests) ? verdict.missingTests : [];
  return {
    summary: typeof payload.summary === "string" ? payload.summary : "",
    // What it objected to first.
    checks: checks.sort((a, b) => Number(b.objected) - Number(a.objected)),
    missing: missing.map((entry: unknown) => text((entry as { case?: unknown } | null)?.case ?? entry)),
    issues: issues.filter((issue) => !checks.some((check) => check.objected && issue.endsWith(check.evidence))),
    suggestions: lines(payload.suggestions),
  };
};
export type Review = ReturnType<typeof reviewOf>;

/** The run's steps in order: the plan, then one group per attempt, then what came after. */
export const buildSteps = (run: Pick<Run, "events" | "plans" | "status">, calls: ToolCall[]): StepGroup[] => {
  const events = [...run.events].sort((a, b) => a.sequence - b.sequence);
  const groups: StepGroup[] = [{ id: "plan", name: "Plan", steps: [] }];
  // By id, not number: after a rejected change or a retry, a run has a second "attempt 1".
  const errors = new Map(run.plans.flatMap((plan) => plan.tasks.flatMap((task) => task.attempts.map((attempt) => [attempt.id, attempt.error] as const))));
  let attempt = "";

  const unclaimed = (group: StepGroup, id: string) => {
    const claimed = new Set(group.steps.flatMap((step) => step.calls ?? []));
    return calls.filter((call) => call.attemptId === id && !claimed.has(call));
  };

  const attemptSteps = (id: string, number: number, started: RunEvent) => {
    const finished = events.find((event) => event.sequence > started.sequence && event.type === "GRAPH_AGENT_FINISHED" && event.payload.attemptNumber === number);
    const mine = calls.filter((call) => call.attemptId === id);
    // The reviewer's reads are recorded under the same attempt; the agent's end at its finish event.
    const worked = finished ? mine.filter((call) => call.createdAt <= finished.createdAt) : mine;
    return {
      id: `work-${id}`,
      label: "Agent works",
      status: `${worked.length} tool call${worked.length === 1 ? "" : "s"}`,
      tone: "muted" as Tone,
      at: started.createdAt,
      facts: [],
      technical: [],
      calls: worked,
    };
  };

  for (const event of events) {
    const last = groups[groups.length - 1];
    if (event.type === "CHANGE_REVISION_REQUESTED") groups.push({ id: `plan-${event.sequence}`, name: "Plan again", steps: [] });
    else if (SETUP.has(event.type) && last.name !== "Setup") groups.push({ id: `setup-${event.sequence}`, name: "Setup", steps: [] });
    if (event.type === "GRAPH_ATTEMPT_STARTED") {
      attempt = String(event.payload.attemptId);
      const number = Number(event.payload.attemptNumber);
      groups.push({ id: attempt, name: `Run, attempt ${number}`, attempt: number, steps: [attemptSteps(attempt, number, event)] });
      continue;
    }
    if (FOLDED.has(event.type)) continue;
    const step = stepOf(event);
    const group = groups[groups.length - 1];
    const error = group.attempt ? errors.get(attempt) : null;
    // An attempt can fail with no failed check; its error then shows only where it was analysed.
    if (error && (step.tone === "danger" || event.type === "GRAPH_FAILURE_ANALYZED")) step.facts.push({ name: "what failed", value: error });
    // The reviewer reads files under the same attempt, after the agent finished.
    if (event.type.startsWith("GRAPH_DIFF_REVIEW_") && group.attempt) step.calls = unclaimed(group, attempt).filter((call) => call.createdAt <= event.createdAt);
    if (event.type === "PLAN_WRITTEN") {
      const plan = run.plans.find((candidate) => candidate.version === event.payload.version);
      if (plan) step.plan = plan;
    }
    if (event.type === "GRAPH_INTERNAL_PLAN_CREATED") {
      const internal = unpacked(event.payload.internalPlan) as Record<string, unknown> | null | undefined;
      // A follow-up round keeps the first change's plan one level down.
      const stored = (isObject(internal?.firstChange) ? internal.firstChange : internal) as Record<string, unknown> | null | undefined;
      // One that cannot be read stays a plain field.
      if (stored && typeof stored === "object" && typeof stored.summary === "string") {
        step.plan = { version: Number(event.payload.planVersion), snapshotHash: "", summary: stored.summary, acceptanceCriteria: stored.expectedBehaviour, tasks: [{ expectedOutput: stored, attempts: [] }] };
        step.facts = step.facts.filter((fact) => fact.name !== "internal plan");
      }
    }
    if (event.type.startsWith("GRAPH_DIFF_REVIEW_")) {
      step.review = reviewOf(event.payload, step.calls);
      // The stored error says the same again in one block, and a change is only sometimes handed to the approver.
      const repeated = (fact: Fact) => fact.name === "what failed" || fact.value === false;
      step.technical.push(...step.facts.filter(repeated));
      step.facts = step.facts.filter((fact) => !repeated(fact) && !["checks", "issues", "suggestions", "summary"].includes(fact.name));
    }
    groups[groups.length - 1].steps.push(step);
  }

  // A review still going has calls and no result yet.
  for (const group of groups.filter((candidate) => candidate.attempt)) {
    const rest = unclaimed(group, group.id);
    if (rest.length)
      group.steps.push({ id: `review-${group.id}`, label: "Review the diff", status: `${rest.length} tool calls`, tone: "muted", at: rest[0].createdAt, facts: [], technical: [], calls: rest });
  }

  // A long setup or check reports progress; show the latest while the run is going.
  const progress = events.filter((event) => event.type === "GRAPH_STEP_PROGRESS").pop();
  if (progress && !hasEnded(run.status) && progress.sequence === events[events.length - 1].sequence)
    groups[groups.length - 1].steps.push({ ...stepOf(progress), label: "In progress", status: "Running", tone: "accent" });
  return groups.filter((group) => group.steps.length);
};

/** How the change now on the table did, and what the reviewer said. A rejected change's results are not it. */
export const verdictOf = (events: RunEvent[]) => {
  const sorted = [...events].sort((a, b) => a.sequence - b.sequence);
  const types = sorted.map((event) => event.type);
  const from = types.lastIndexOf("GRAPH_ATTEMPT_STARTED");
  let current = from > types.lastIndexOf("CHANGE_REVISION_REQUESTED") ? sorted.slice(from) : [];
  // When the budget ran out, the change shown is an earlier attempt's: that attempt's results count, not the last one's.
  const ready = current.find((event) => event.type === "GRAPH_DIFF_ARTIFACT_CREATED" && event.payload.unfinished);
  if (ready) {
    const start = sorted.findIndex((event) => event.type === "GRAPH_ATTEMPT_STARTED" && event.payload.attemptId === ready.payload.attemptId);
    current = [...sorted.slice(start, types.indexOf("GRAPH_ATTEMPT_STARTED", start + 1)), ready];
  }
  const last = (prefix: string) => [...current].reverse().find((event) => event.type === `${prefix}_PASSED` || event.type === `${prefix}_FAILED`);
  const checks = [
    ["Policy", "GRAPH_POLICY"],
    ["Verification", "GRAPH_VERIFICATION"],
    ["Review", "GRAPH_DIFF_REVIEW"],
  ].flatMap(([name, prefix]) => {
    const event = last(prefix);
    return event ? [{ name, passed: event.type.endsWith("_PASSED") }] : [];
  });
  const review = last("GRAPH_DIFF_REVIEW")?.payload ?? {};
  const list = (value: unknown) => (Array.isArray(value) ? value.map(text) : []);
  return {
    checks,
    summary: typeof review.summary === "string" ? review.summary : "",
    // Only the change on the table has one: an earlier attempt never got this far.
    unmet: list(current.find((event) => event.type === "GRAPH_DIFF_ARTIFACT_CREATED")?.payload.unmet),
    unfinished: text(current.find((event) => event.type === "GRAPH_DIFF_ARTIFACT_CREATED")?.payload.unfinished ?? ""),
    notes: list(current.find((event) => event.type === "GRAPH_DIFF_ARTIFACT_CREATED")?.payload.approverNotes),
    objections: list(review.issues),
    suggestions: list(review.suggestions),
  };
};

/** Each tool as a sentence starts: what it did, and the same for a call that was refused or has not ended. */
const VERBS: Record<string, [string, string]> = {
  read_file: ["Read", "read"],
  list_files: ["Listed the files in", "list the files in"],
  search_code: ["Searched for", "search for"],
  edit_file: ["Edited", "edit"],
  run_command: ["Ran", "run"],
  run_check: ["Ran the check", "run the check"],
  skip_reproduction: ["Said why no test can show it", "say why no test can show it"],
  compare_versions: ["Compared with the old version", "compare with the old version"],
  answer_finding: ["Answered the finding", "answer the finding"],
  finish: ["Finished", "finish"],
  verdict: ["Gave its verdict", "give its verdict"],
};

/** A call as one readable line: "Read" "Loader.java" "lines 1–400". A tool this page does not know keeps its name. */
export const describeCall = (call: ToolCall) => {
  const input = call.input ?? {};
  const [did, does] = VERBS[call.name] ?? [call.name, call.name];
  const verb = call.status === "COMPLETED" || !VERBS[call.name] ? did : call.status === "DENIED" || call.status === "FAILED" ? `Tried to ${does}` : does[0].toUpperCase() + does.slice(1);
  const path = typeof input.path === "string" ? input.path : "";
  const from = input.startLine ?? 1;
  if (call.name === "read_file") return { verb, what: path.split("/").pop() || path, note: input.endLine ? `lines ${from}–${input.endLine}` : input.startLine ? `from line ${from}` : "" };
  if (call.name === "edit_file") return { verb, what: path.split("/").pop() || path, note: "" };
  if (call.name === "list_files") return { verb, what: path && path !== "." ? path : "the repository", note: "" };
  if (call.name === "search_code")
    return { verb, what: `“${input.query ?? ""}”${path && path !== "." ? ` in ${path}` : ""}`, note: /^No matches/.test(call.output ?? "") ? "no matches" : "" };
  if (call.name === "verdict") return { verb, what: "", note: "" };
  return { verb, what: String(input.command ?? input.check ?? input.path ?? input.query ?? input.feedback ?? (input.status === "done" ? "" : (input.status ?? ""))), note: "" };
};

const COUNTED: Array<[string, string, string]> = [
  ["read_file", "read", "reads"],
  ["search_code", "search", "searches"],
  ["edit_file", "edit", "edits"],
  ["run_command", "command", "commands"],
  ["run_check", "check", "checks"],
];

/** The calls in one sentence, or "" when there is nothing to count. A refused edit changed nothing, so it is not one. */
export const callsSummary = (calls: ToolCall[]) => {
  const done = calls.filter((call) => call.status === "COMPLETED");
  const parts = COUNTED.flatMap(([name, one, many]) => {
    const count = done.filter((call) => call.name === name).length;
    const files = name === "edit_file" ? new Set(done.filter((call) => call.name === name).map((call) => call.input?.path)).size : 0;
    return count ? [`${count} ${count === 1 ? one : many}${files ? ` in ${files} ${files === 1 ? "file" : "files"}` : ""}`] : [];
  });
  const refused = calls.filter((call) => call.status === "DENIED" || call.status === "FAILED").length;
  if (refused) parts.push(`${refused} refused or in error`);
  return parts.length ? `${parts.join(", ")}.` : "";
};

/** The numbered lines a file read gave back, or null when the output is not one (a refusal). */
export const readLines = (output: string): DiffLine[] | null => {
  const rows = output.split("\n").slice(1).map((row) => /^\s*(\d+)\t(.*)$/s.exec(row));
  const lines = rows.flatMap((row) => (row ? [{ type: "ctx" as const, new: Number(row[1]), text: row[2] }] : []));
  return lines.length ? lines : null;
};

/** An edit as the lines it took out and put in. Null when the text is missing or was cut on the way here: half an edit would mislead. */
export const editLines = (input: ToolCall["input"]): DiffLine[] | null => {
  const { oldText, newText } = input ?? {};
  if (typeof oldText !== "string" || typeof newText !== "string" || [oldText, newText].some((side) => /\n\[cut: \d+ characters\]$/.test(side))) return null;
  const before = oldText ? oldText.split("\n") : [];
  const after = newText ? newText.split("\n") : [];
  // The longest run of lines both sides share, in order; at most 10,000 characters a side, so the table stays small.
  const shared = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i--) for (let j = after.length - 1; j >= 0; j--) shared[i][j] = before[i] === after[j] ? shared[i + 1][j + 1] + 1 : Math.max(shared[i + 1][j], shared[i][j + 1]);
  const lines: DiffLine[] = [];
  for (let i = 0, j = 0; i < before.length || j < after.length; )
    if (i < before.length && j < after.length && before[i] === after[j]) {
      lines.push({ type: "ctx", text: before[i++] });
      j++;
    } else if (j >= after.length || (i < before.length && shared[i + 1][j] >= shared[i][j + 1])) lines.push({ type: "del", text: before[i++] });
    else lines.push({ type: "add", text: after[j++] });
  return lines;
};

/** The label of a call. A command that ran is COMPLETED whether its tests passed or not, so read its own verdict. */
export const callOutcome = (call: ToolCall): { label: string; tone: Tone } | null => {
  if (call.status === "DENIED") return { label: "Refused", tone: "warn" };
  if (call.status === "FAILED") return { label: "Error", tone: "danger" };
  if (call.status !== "COMPLETED") return { label: "Running", tone: "accent" };
  if (call.name !== "run_command" && call.name !== "run_check") return null;
  const verdict = /(?:^|check: )(PASSED|FAILED \(exit code -?\d+\)|TIMED OUT after [\d.]+s)$/m.exec(call.output ?? "")?.[1];
  if (!verdict) return null;
  if (verdict === "PASSED") return { label: "Passed", tone: "ok" };
  return { label: verdict.startsWith("FAILED") ? "Failed" : "Timed out", tone: "danger" };
};

const WAITING_FOR: Record<string, "plan" | "publish"> = { AWAITING_PLAN_APPROVAL: "plan", AWAITING_PUBLISH_APPROVAL: "publish" };

/** What the summary says while collapsed: a decision waiting for a person above all, else how the run stands. */
export const summaryMark = (status: ReturnType<typeof runStatus>, checks: Array<{ passed: boolean }>): { label: string; tone: Tone } => {
  if (status.group === "waiting") return { label: "Waiting for you", tone: "warn" };
  if (status.group === "done" && checks.length && checks.every((check) => check.passed)) return { label: "All checks passed", tone: "ok" };
  return { label: status.label, tone: status.tone };
};

/** Whether the summary is open. What waits for a person opens it whatever they chose before, until they close it on that very decision. */
export const summaryOpen = (waitingFor: string | null, closedOn: string | null, kept: boolean) => (waitingFor ? closedOn !== waitingFor : kept);

/** The approval a person can decide now: the newest still pending one of the kind the run waits for. */
export const pendingApproval = (run: Pick<Run, "status" | "approvals">) => {
  const type = WAITING_FOR[run.status];
  if (!type) return null;
  const approval = run.approvals
    .filter((candidate) => candidate.status === "PENDING" && candidate.type === type.toUpperCase())
    .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))[0];
  return approval ? { type, snapshotHash: approval.snapshotHash } : null;
};

/** The one version of the product: the backend's build (its release when the build is unknown); `differ` only when the page was built apart from it. */
export const buildLabels = (health: { version: string; build: string } | undefined, page: string) => {
  const label = health ? (health.build !== "unknown" ? health.build : `v${health.version}`) : null;
  return { label, short: label && shortBuild(label), differ: !!health && health.build !== "unknown" && page !== "unknown" && health.build !== page };
};

/** `v0.2.0-168-g05b70d4` (release, changes since it, commit) as `v0.2.0+168`; `-dirty` is kept; anything else stays as it is. */
export const shortBuild = (build: string) => {
  const parts = /^(.+)-(\d+)-g[0-9a-f]+(-dirty)?$/.exec(build);
  return parts ? `${parts[1]}+${parts[2]}${parts[3] ?? ""}` : build;
};

/** A plan's examples, one per line; anything that is not a list is kept whole, so no plan reads as empty. */
export const criteriaOf = (plan: Pick<Run["plans"][number], "acceptanceCriteria">): string[] =>
  Array.isArray(plan.acceptanceCriteria) ? plan.acceptanceCriteria.map(String) : plan.acceptanceCriteria ? [text(plan.acceptanceCriteria)] : [];

/** What a person asked for on each plan version, oldest first: the comment of the decision made on that version. */
export const planRequests = (run: Pick<Run, "plans" | "approvals">) =>
  run.approvals
    .filter((approval) => approval.type === "PLAN" && approval.comment && approval.status === "REJECTED")
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    .map((approval) => ({ version: run.plans.find((plan) => plan.snapshotHash === approval.snapshotHash)?.version, comment: approval.comment as string }));

/**
 * One example of a plan as what is given, what the code does now and what it will do, or null when it is not written that way:
 * the model writes them as sentences, so a caller shows any other one whole.
 */
export const exampleOf = (line: string) => {
  const parts = /^given (.+?), ((?:(?!, ).)*?\b(?:now|current)\b.*?);? (?:and |but )?after the change,? (.+?)\.?$/is.exec(line.trim());
  if (!parts) return null;
  const given = parts[1][0].toUpperCase() + parts[1].slice(1);
  const now = parts[2].replace(/^the (?:current )?code (?:now )?(?:(?:gives|returns) )?/i, "");
  const after = parts[3].replace(/^it (?:now )?(?:(?:gives|returns) )?/i, "");
  // Only what was added, when the new result is the old one with more after it.
  const quoted = (value: string) => /^`([^`]+)`$/.exec(value)?.[1];
  const [before, result] = [quoted(now), quoted(after)];
  const added = before && result && result !== before && result.startsWith(before) ? result.slice(before.length) : "";
  return { given, now, after, added, same: now === after || /\bstill\b|\bthe same\b/i.test(after) };
};

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

export type PlanVersion = Run["plans"][number];

/** A line before and after without the indentation all of it shares, which only pushes it to the side; what the change does to it stays visible. */
export const withoutSharedIndent = (before: string, after: string) => {
  const lines = [before, ...after.split("\n")].filter((line) => line.trim());
  const shared = Math.min(...lines.map((line) => line.length - line.trimStart().length));
  const cut = (text: string) => text.split("\n").map((line) => line.slice(shared)).join("\n");
  return lines.length ? { before: cut(before), after: cut(after) } : { before, after };
};

/** A question only the person can settle; `recommended` is the number (from 1) of the option the plan is written for. */
export interface PlanQuestion {
  question: string;
  options: Array<{ answer: string; leadsTo: string }>;
  recommended: number;
}

/** What the person has picked for one question: an option's number (from 1), or their own words. */
export type Answer = number | string | null;

export const isAnswered = (answer: Answer | undefined) => (typeof answer === "string" ? answer.trim() !== "" : answer != null);

/** How many questions are still open, and whether the answers have the plan written again: it is written for the recommended ones. */
export const answersState = (questions: PlanQuestion[], answers: Answer[]) => {
  const open = questions.filter((_, index) => !isAnswered(answers[index])).length;
  return { open, replans: !open && questions.some(({ recommended }, index) => answers[index] !== recommended) };
};

/** One question as a line of the plan. */
export const questionLine = ({ question, options, recommended }: PlanQuestion) =>
  `${question} ${options.map(({ answer }, index) => `${String.fromCharCode(97 + index)}) ${answer}${index + 1 === recommended ? " (recommended)" : ""}`).join("; ")}`;

/** The parts of a plan a person can read and comment on, from what the plan stored. */
export const planParts = (plan: Run["plans"][number]) => {
  const stored = (plan.tasks[0]?.expectedOutput ?? {}) as Record<string, unknown>;
  return {
    summary: plan.summary,
    questions: strings(stored.questions),
    // Checked by the server before it is stored. Plans from before 2026-12-26 have none.
    decisions: (Array.isArray(stored.decisions) ? stored.decisions : []) as PlanQuestion[],
    answered: strings(stored.answered),
    examples: criteriaOf(plan),
    files: strings(stored.filesToEdit),
    tests: strings(stored.testStrategy),
    // Plans from before 2026-12-22 have none.
    testedBy: (Array.isArray(stored.testedBy) ? stored.testedBy : []).map((entry: { file?: string; answer?: string; tests?: unknown }) => {
      const found = strings(entry.tests).join(", ");
      return `${entry.file}: ${found || ({ "no test": "no test reaches it", "nothing to test": "nothing to test" }[entry.answer ?? ""] ?? "the plan could not tell")}`;
    }),
    // Shown as a diff; `note` is the one-line form a comment on it quotes.
    testsToChange: (Array.isArray(stored.testsToChange) ? stored.testsToChange : []).map((change: { file?: string; line?: number; text?: string; expect?: string }) => {
      const [where, before, after] = [`${change.file} line ${change.line}`, String(change.text).trim(), String(change.expect).trim()];
      return { where, before, after, note: `${where}: ${before} → ${after}` };
    }),
    // Untrimmed: the indentation is written too. `after` is empty when the line goes, several lines when one is added.
    dependencyChanges: (Array.isArray(stored.dependencyChanges) ? stored.dependencyChanges : []).map((change: { file?: string; line?: number; text?: string; after?: string; why?: string }) => {
      const [before, after] = [String(change.text), String(change.after)];
      const where = `${change.file} line ${change.line}${change.why ? `: ${change.why}` : ""}`;
      return { where, before, after, note: `${change.file} line ${change.line}: ${before.trim()} → ${after === "" ? "removed" : after.split("\n").map((line) => line.trim()).join(" and ")}` };
    }),
    // The planner's proposal; a label on the ticket (Run.taskType) wins over it.
    taskType: typeof stored.taskType === "string" ? stored.taskType : null,
    taskTypeReason: typeof stored.taskTypeReason === "string" ? stored.taskTypeReason : "",
    risk: typeof stored.risk === "string" ? stored.risk : null,
    // The internal plan's copy has each one's number in its text, the written plan's has none: the list numbers both.
    requirements: strings(stored.requirements).map((line, index) => (line.startsWith(`${index + 1}. `) ? line.slice(`${index + 1}. `.length) : line)),
  };
};

// What each kind of task asks of the agent, in the person's words; the rules themselves are RULES in src/services/taskTypes.ts.
const TASK_HELP: Record<string, string> = {
  "bug fix": "The code gives a wrong result. A new test must fail because of the bug before the code changes, and pass after.",
  feature: "The ticket asks for something new. The change must come with a test of the new behaviour, or say why no test can show it.",
  refactor: "The code gets a different structure, and every result must stay exactly as it was. Tests of what the code does today must pass before it changes, and again after.",
  upgrade: "A dependency or tool moves to another version, and the build and every check must stay green.",
  "tests or docs": "Only tests and the files this plan names may change. The program itself stays as it is.",
};

/** The tooltip on a plan's kind of task: what it means for the work, and who chose it. */
export const taskHelp = (label: string | null, proposed: string | null) => {
  const help = TASK_HELP[label ?? proposed ?? ""];
  if (!help) return "A plain change: no label on the ticket and nothing in this plan says a more exact kind of task. The agent must show the problem with a failing test before it changes code, or say why no test can.";
  return `${help} ${label ? "Set by the ticket's label." : "Proposed by this plan: if it is wrong, say so when you request changes."}`;
};

/** A plan's kind of task as its chip says it: the label's, else the plan's, with the plan before it when that proposed another. */
export const taskOf = (label: string | null, plan: Run["plans"][number], before?: Run["plans"][number]) => {
  const type = label ?? planParts(plan).taskType ?? "change";
  const was = label || !before ? type : (planParts(before).taskType ?? "change");
  return { type, text: was === type ? type : `${type}, was ${was}` };
};

/** The chip colour for a kind of task. Its own colours, not the risk's green, amber and red: no kind is good or bad. */
export const taskTone = (type: string) =>
  ({ "bug fix": "task-bug", feature: "task-feature", refactor: "task-refactor", upgrade: "task-upgrade", "tests or docs": "task-docs" })[type] ?? "muted";

/** The chip colour for the risk the model wrote: green, amber or red; anything else stays plain. */
export const riskTone = (risk: string) => ({ low: "ok", medium: "warn", high: "danger" })[risk] ?? "";

/** A comment on one part of the plan (`part` names it: "example 3", "file"), kept until the person sends their feedback. */
export interface LineNote {
  part: string;
  /** The text of the line the comment is about; empty for the summary. */
  line: string;
  text: string;
}

const QUOTE_LENGTH = 70;

/** The feedback sent with a request for changes: each comment with the part and line it is about, then the free text. */
export const joinFeedback = (notes: LineNote[], free: string) =>
  [
    ...notes.map((note) => `On ${note.part}${note.line ? ` "${note.line.length > QUOTE_LENGTH ? `${note.line.slice(0, QUOTE_LENGTH).trimEnd()}…` : note.line}"` : ""}: ${note.text}`),
    free.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");

export const pullRequestUrl = (run: Pick<Run, "artifacts">) =>
  run.artifacts.filter((artifact) => artifact.type === "PULL_REQUEST" && artifact.storagePath.startsWith("https://")).pop()?.storagePath;

export interface DiffLine {
  type: "hunk" | "add" | "del" | "ctx";
  old?: number;
  new?: number;
  text: string;
}

export interface DiffFile {
  path: string;
  kind: "New" | "Deleted" | "Changed";
  added: number;
  removed: number;
  lines: DiffLine[];
}

export const parseDiff = (diff: string): DiffFile[] =>
  diff
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith("diff --git "))
    .map((part) => {
      const rows = part.replace(/\n$/, "").split("\n");
      const path = /^diff --git a\/.+ b\/(.+)$/.exec(rows[0])?.[1] ?? rows[0];
      const header = rows.slice(0, rows.findIndex((row) => row.startsWith("@@")) >>> 0);
      const kind = header.some((row) => row.startsWith("new file")) ? "New" : header.some((row) => row.startsWith("deleted file")) ? "Deleted" : "Changed";
      const file: DiffFile = { path, kind, added: 0, removed: 0, lines: [] };
      let before = 0;
      let after = 0;
      let inHunk = false;
      for (const row of rows) {
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
        if (hunk) {
          before = Number(hunk[1]);
          after = Number(hunk[2]);
          inHunk = true;
          file.lines.push({ type: "hunk", text: row });
        } else if (!inHunk || row.startsWith("\\")) continue;
        else if (row.startsWith("+")) {
          file.added += 1;
          file.lines.push({ type: "add", new: after++, text: row.slice(1) });
        } else if (row.startsWith("-")) {
          file.removed += 1;
          file.lines.push({ type: "del", old: before++, text: row.slice(1) });
        } else file.lines.push({ type: "ctx", old: before++, new: after++, text: row.slice(1) });
      }
      return file;
    });
