import { ApprovalType, ExecutionStatus } from "@prisma/client";
import prisma from "../db";
import { IssueTrackerAdapter, TrackerComment } from "../integrations/types";
import { describeError } from "../utils/safeError";
import type { AgentPlan } from "./agentGraph/planning";
import { describeDependencyChange } from "./agentGraph/repoPolicy";
import { PlanVerification, TestCoverage, describeTestCoverage } from "./toolchain";
import { TaskType, describeTaskType } from "./taskTypes";
import { DecisionAnswers, answersIn, describeDecision, readDecisions, settleDecisions } from "./planDecisions";
import { RETRYABLE, approvePlan, decideApproval, requestChangeRevision, requestPlanRevision, retryExecution } from "./executionService";

/**
 * The conversation about an execution on its ticket: the agent posts its plan
 * and later its change, and approvers reply there. Replies end in the same
 * decisions as the API (decideApproval, requestPlanRevision), so the ticket
 * is one channel and a frontend can be another.
 */

/** Ends every comment the agent posts, so its own comments are never read as replies. */
export const AGENT_SIGNATURE = "— Tickwright";
// Comments posted before the rename still sit on open cards; they must not be read as replies.
const EARLIER_SIGNATURES = ["— Agent Orchestrator"];

export const signed = (text: string) => `${text}\n\n${AGENT_SIGNATURE}`;

export const isAgentComment = (text: string) =>
  [AGENT_SIGNATURE, ...EARLIER_SIGNATURES].some((signature) => text.trimEnd().endsWith(signature));

const COMMANDS = "Reply `/approve` to go ahead, `/reject` to stop, or write what should change (or `/reject <what should change>`) and I'll revise the plan.";

const DECISION_COMMANDS = "Reply `/approve` with your answers, such as `/approve 1a 2b`. To answer in your own words, put it on its own line, such as `1: your answer`. Reply `/reject` to stop, or write what should change and I'll revise the plan.";

// The approver should know before approving when nothing will test the change.
const VERIFICATION_NOTES: Record<PlanVerification, string> = {
  checks: "",
  discovery: "**No checks are set for this repository yet:** I'll propose a setup and checks during the run, and the pull request will say they are not approved.",
  none: "**Unverified:** this repository has no checks, so nothing will test the change; you will have to check it yourself.",
};

/** The tests the planner found for the code it changes, for the person to correct; code no test reaches has its own note. */
const describeTestedBy = (testedBy: AgentPlan["testedBy"] = []) => {
  const shown = testedBy.filter((entry) => entry.answer === "tests" || entry.answer === "not said");
  if (!shown.length) return "";
  return [
    "**Existing tests of the code I'll change:**",
    ...shown.map((entry) => `- ${entry.file}: ${entry.tests.join(", ") || "I could not tell"}`),
  ].join("\n");
};

export const formatPlanComment = (
  plan: AgentPlan,
  version: number,
  verification: PlanVerification = "checks",
  coverage?: TestCoverage,
  taskType?: string | null,
  earlierTaskType?: TaskType | null,
) =>
  [
    `**Plan${version > 1 ? ` (version ${version})` : ""}:** ${plan.summary}`,
    describeTaskType(taskType, plan, earlierTaskType).trim(),
    plan.expectedBehaviour.length
      ? ["**What I understood the change must do:**", ...plan.expectedBehaviour.map((example) => `- ${example}`)].join("\n")
      : "",
    plan.answered?.length ? ["**What you already answered:**", ...plan.answered.map((answer) => `- ${answer}`)].join("\n") : "",
    plan.decisions?.length
      ? ["**I need your answer before I can start** (an answer I don't recommend means I revise the plan first):", ...plan.decisions.map(describeDecision)].join("\n")
      : "",
    plan.questions.length
      ? ["**I'm not sure about this; if you meant something else, say so:**", ...plan.questions.map((question) => `- ${question}`)].join("\n")
      : "",
    plan.filesToEdit.length ? `**Files I expect to change:** ${plan.filesToEdit.join(", ")}` : "",
    plan.testStrategy.length ? ["**How I'll check it:**", ...plan.testStrategy.map((step) => `- ${step}`)].join("\n") : "",
    plan.testsToChange?.length
      ? [
          "**Existing tests I need to change (approving the plan allows these lines and no others):**",
          ...plan.testsToChange.map((change) => `- ${change.file} line ${change.line}: \`${change.text.trim()}\` → ${change.expect}`),
        ].join("\n")
      : "",
    plan.dependencyChanges?.length
      ? [
          "**Dependency lines this changes (approving the plan installs these before I start, and allows no others):**",
          ...plan.dependencyChanges.map((change) => `- ${describeDependencyChange(change)}${change.why ? `: ${change.why}` : ""}`),
        ].join("\n")
      : "",
    describeTestedBy(plan.testedBy),
    VERIFICATION_NOTES[verification],
    // With no checks at all the note above already says nothing will test it.
    verification === "none" ? "" : describeTestCoverage(coverage),
    plan.decisions?.length ? DECISION_COMMANDS : COMMANDS,
  ]
    .filter(Boolean)
    .join("\n\n");

/** `verification` is what the checks and the reviewer found (describeVerification); `answers`, a round's answers to review bots' findings (describeFindingAnswers); `edited`, describeTicketEdit. */
export const formatPublishComment = (files: string[], verification: string, followUp = false, answers = "", edited = "") =>
  [
    followUp ? "**The change for your feedback is ready.**" : "**The change is ready.**",
    files.length ? `**Changed:** ${files.join(", ")}` : "",
    verification,
    answers,
    edited ||
      (followUp
        ? "Reply `/approve` to push it to the pull request, `/reject <what should change>` and a new round makes the change again with your feedback, or `/reject` alone to leave the pull request as it is."
        : "Reply `/approve` to open a draft pull request, `/reject <what should change>` and I'll revise the plan with your feedback and make the change again, or `/reject` alone to stop."),
  ]
    .filter(Boolean)
    .join("\n\n");

type Ticket = { title: string; description: string | null };
const MAX_CHANGED_LINES = 20;

/** The lines removed and added between two texts of a ticket, quoted so none can read as a command (row 96). Lines are compared as a set: moving one is no change. */
const quoteTicketChange = (before: Ticket, after: Ticket) => {
  const lines = (ticket: Ticket) => [ticket.title, ...(ticket.description ?? "").split(/\r?\n/)].map((line) => line.trim()).filter(Boolean);
  const old = lines(before);
  const now = lines(after);
  const changed = [
    ...old.filter((line) => !now.includes(line)).map((line) => `> − ${line.slice(0, 200)}`),
    ...now.filter((line) => !old.includes(line)).map((line) => `> + ${line.slice(0, 200)}`),
  ];
  if (!changed.length) return "";
  const more = changed.length > MAX_CHANGED_LINES ? [`> … and ${changed.length - MAX_CHANGED_LINES} more lines`] : [];
  return ["What changed:", ...changed.slice(0, MAX_CHANGED_LINES), ...more].join("\n");
};

/** Posted when an edit replaced a plan whose change had not started. */
export const formatTicketChange = (before: Ticket, after: Ticket) =>
  ["**The ticket changed, so I've stopped the earlier plan and I'm planning again from the new text.** I'll post the new plan here for approval.", quoteTicketChange(before, after)]
    .filter(Boolean)
    .join("\n\n");

// What each reply does to a change made from the text before an edit: /approve drops the edit, since a finished ticket is not planned again (row 96).
const EDITED_CHOICES =
  "reply `/approve` to open a draft pull request with the change as planned (the edit is then not made), `/reject <what should change>` and I'll plan again from the new text with your feedback, or `/reject` alone to drop this change, and I'll plan again from the new text.";

/**
 * Posted once per edit made while the ticket's change was being built or awaited approval: the change
 * finishes as planned and the person decides at publish approval. `publishing`: it was already approved.
 */
export const formatTicketEditedDuringChange = (planned: Ticket, now: Ticket, publishing: boolean) =>
  [
    publishing
      ? "**The ticket was edited after its change was approved.** The pull request is being opened with the change as planned; this edit is not in it."
      : "**The ticket was edited while I'm making its change.** The change follows the text its plan was approved from, so this edit is not in it.",
    quoteTicketChange(planned, now),
    publishing ? "" : `When the change is ready, ${EDITED_CHOICES}`,
  ]
    .filter(Boolean)
    .join("\n\n");

/** Posted once per edit after the ticket's pull request opened: edits never change it; a reply asking for changes does. */
export const formatTicketEditedAfterPullRequest = (planned: Ticket, now: Ticket, closed: boolean) =>
  [
    closed
      ? "**The ticket was edited after its pull request was closed.** Nothing more is done for this ticket, so this edit is not made."
      : "**The ticket was edited after its pull request opened.** I don't change the pull request from edits, so this one is not in it.",
    quoteTicketChange(planned, now),
    closed
      ? "For more work, open a new ticket."
      : "To have it made, reply here with what should change and a new round will update the pull request, or open a new ticket for separate work.",
  ]
    .filter(Boolean)
    .join("\n\n");

/** The change comment's closing part when the ticket was edited after the plan: it replaces the usual choices. */
export const describeTicketEdit = (planned: Ticket, now: Ticket) =>
  ["**The ticket was edited after this change was planned; the change follows the earlier text.**", quoteTicketChange(planned, now), `To decide, ${EDITED_CHOICES}`]
    .join("\n\n");

export type ReplyAction =
  | { kind: "ignore" }
  | { kind: "unauthorized" }
  | { kind: "approve"; note?: string }
  | { kind: "reject"; reason?: string }
  | { kind: "revise"; feedback: string }
  | { kind: "hint" };

const COMMAND = /^\/(approve|reject)\b\s*([\s\S]*)$/i;
// A reply starting like a command (`/aprove`), not a path such as `/api/users`.
const UNKNOWN_COMMAND = /^\/[a-z]+(\s|$)/i;

/** Who may decide: a tracker user id or name from the connection's `approvers`. */
export const isApprover = (comment: Pick<TrackerComment, "authorId" | "authorName">, approvers: string[]) => {
  const names = approvers.map((approver) => approver.replace(/^@/, "").toLowerCase());
  return names.includes(comment.authorId.toLowerCase()) || names.includes(comment.authorName.toLowerCase());
};

/**
 * What a reply asks for. Only `/approve` approves; on a plan, any other text
 * is feedback for a revision, so a misread reply can at worst cost a revised
 * plan. On a change waiting to be published, only the commands count.
 * `/reject <feedback>` revises a plan or a change instead of stopping (user's
 * rule, 2026-11-26; a first change too since row 79); a bare `/reject` stops.
 */
export const replyAction = (comment: TrackerComment, approvers: string[], type: ApprovalType): ReplyAction => {
  const text = comment.text.trim();
  if (!text || isAgentComment(text)) return { kind: "ignore" };
  const command = COMMAND.exec(text);
  if (!isApprover(comment, approvers)) {
    // Ordinary discussion is not a decision attempt; only command-like replies need an explanation.
    return command || UNKNOWN_COMMAND.test(text) ? { kind: "unauthorized" } : { kind: "ignore" };
  }
  if (command) {
    const rest = command[2].trim() || undefined;
    if (command[1].toLowerCase() === "approve") return { kind: "approve", note: rest };
    return rest ? { kind: "revise", feedback: rest } : { kind: "reject", reason: rest };
  }
  // A mistyped command gets a hint instead of costing a revised plan.
  if (UNKNOWN_COMMAND.test(text) || type !== "PLAN") return { kind: "hint" };
  return { kind: "revise", feedback: text };
};

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];

const AWAITING: ExecutionStatus[] = ["AWAITING_PLAN_APPROVAL", "AWAITING_PUBLISH_APPROVAL"];

/**
 * Acts on approvers' replies to executions waiting for a decision in the
 * repository this tracker connection feeds. Without `approvers` in the
 * connection's config nothing is read: only the API decides. Only replies
 * after the pending approval was requested count, each one once.
 */
export const handleTicketReplies = async (adapter: IssueTrackerAdapter, trackerConfig: Record<string, unknown>) => {
  const approvers = strings(trackerConfig.approvers);
  if (!approvers.length) return;
  const executions = await prisma.execution.findMany({
    where: {
      repositoryId: String(trackerConfig.repositoryId),
      status: { in: AWAITING },
      workItem: { externalSystem: adapter.externalSystem },
    },
    include: {
      workItem: true,
      plans: { orderBy: { version: "desc" }, take: 1, include: { tasks: true } },
      approvals: { where: { status: "PENDING" }, orderBy: { requestedAt: "desc" }, take: 1 },
    },
  });
  for (const execution of executions) {
    const publishing = execution.parentExecutionId ? "Approved. I'm pushing it to the pull request." : "Approved. I'm opening the draft pull request.";
    const approval = execution.approvals[0];
    if (!approval) continue;
    const say = (text: string) => adapter.comment(trackerConfig, execution.workItem.externalId, signed(text));
    try {
      const comments = await adapter.fetchComments(trackerConfig, execution.workItem.externalId, approval.requestedAt);
      for (const comment of comments) {
        if (comment.createdAt <= approval.requestedAt) continue;
        const messageId = `tracker-reply:${adapter.externalSystem}:${comment.id}`;
        if (await prisma.inboxReceipt.findUnique({ where: { messageId } })) continue;
        const action = replyAction(comment, approvers, approval.type);
        await prisma.inboxReceipt.create({ data: { messageId, consumer: "ticket-reply" } });
        if (action.kind === "ignore") continue;
        if (action.kind === "unauthorized") {
          await say(`@${comment.authorName}, only this project's approvers can decide here, so this reply was not acted on.`);
          continue;
        }
        if (action.kind === "hint") {
          await say(approval.type === "PLAN" ? `I didn't act on that. ${COMMANDS}` : "To decide on this change, reply `/approve`, `/reject <what should change>`, or `/reject` alone to stop.");
          continue;
        }
        const actor = `${adapter.externalSystem.toLowerCase()}:${comment.authorName}`;
        const what = approval.type === "PLAN" ? "plan" : "change";
        if (action.kind === "revise" && approval.type === "PUBLISH") {
          const { revised, replanned } = await requestChangeRevision(execution.id, approval.snapshotHash, actor, action.feedback);
          await say(
            !replanned
              ? "Thanks. I've dropped this change and left the pull request as it is; a new round will make the change again with your feedback, and I'll ask you to approve it before pushing."
              : revised
                ? "Thanks. I've dropped this change and I'm revising the plan with your feedback; I'll ask you to approve the new plan before I make the change again."
                : "The plan was revised too many times without a change being published, so I've stopped.",
          );
        } else if (action.kind === "revise") {
          const { revised } = await requestPlanRevision(execution.id, approval.snapshotHash, actor, action.feedback);
          await say(revised ? "Thanks, I'm revising the plan with your feedback." : "The plan was revised too many times without approval, so I've stopped.");
        } else {
          const approved = action.kind === "approve";
          const note = approved ? action.note : action.reason;
          if (approved && approval.type === "PLAN") {
            const { decisions } = readDecisions((execution.plans[0]?.tasks[0]?.expectedOutput as { decisions?: unknown } | null)?.decisions);
            const said: { answers: DecisionAnswers; rest?: string } = decisions.length ? answersIn(note ?? "", decisions.length) : { answers: [], rest: note };
            const { open, replan } = settleDecisions(decisions, said.answers);
            if (open.length) {
              await say(["I can't start yet. I still need your answer to:", ...open.map((decision) => describeDecision(decision, decisions.indexOf(decision))), "", DECISION_COMMANDS].join("\n"));
              continue;
            }
            await approvePlan(execution.id, approval.snapshotHash, actor, said.rest, said.answers);
            if (replan) {
              await say("Thanks. Your answers change the plan, so I'm revising it; I'll ask you to approve the new one before I start.");
              break;
            }
          } else await decideApproval(execution.id, approval.type, approved, approval.snapshotHash, actor, note);
          await say(
            approved
              ? approval.type === "PLAN" ? "Plan approved. I'm starting on the change." : publishing
              : `Stopped: the ${what} was rejected${note ? ` (${note})` : ""}.`,
          );
        }
        // The approval this reply decided is no longer pending; later replies wait for the next one.
        break;
      }
    } catch (error) {
      console.error(`Ticket replies for execution ${execution.id} failed: ${describeError(error)}`);
    }
  }
};

/** What a reply on a ticket whose newest execution failed or was blocked asks for: only an approver's `/retry` starts anything. */
export const retryAction = (comment: TrackerComment, approvers: string[]) => {
  const text = comment.text.trim();
  if (!/^\/retry\b/i.test(text) || isAgentComment(text)) return "ignore" as const;
  return isApprover(comment, approvers) ? ("retry" as const) : ("unauthorized" as const);
};

/**
 * Reads replies on the tickets still in a ready list (`externalIds`) whose newest execution failed or
 * was blocked: polls start nothing for them, since the version they have was already tried (row 100).
 * An approver's `/retry` plans the ticket again; other replies there are left alone.
 */
export const handleRetryReplies = async (adapter: IssueTrackerAdapter, trackerConfig: Record<string, unknown>, externalIds: string[]) => {
  const approvers = strings(trackerConfig.approvers);
  if (!approvers.length || !externalIds.length) return;
  const workItems = await prisma.workItem.findMany({
    where: { externalSystem: adapter.externalSystem, externalId: { in: externalIds } },
    include: { executions: { where: { parentExecutionId: null }, orderBy: { createdAt: "desc" }, take: 1 } },
  });
  for (const workItem of workItems) {
    const failed = workItem.executions[0];
    if (!failed || !RETRYABLE.includes(failed.status) || !failed.completedAt) continue;
    const say = (text: string) => adapter.comment(trackerConfig, workItem.externalId, signed(text));
    try {
      const comments = await adapter.fetchComments(trackerConfig, workItem.externalId, failed.completedAt);
      for (const comment of comments) {
        if (comment.createdAt <= failed.completedAt) continue;
        const action = retryAction(comment, approvers);
        if (action === "ignore") continue;
        const messageId = `tracker-reply:${adapter.externalSystem}:${comment.id}`;
        if (await prisma.inboxReceipt.findUnique({ where: { messageId } })) continue;
        await prisma.inboxReceipt.create({ data: { messageId, consumer: "ticket-reply" } });
        if (action === "unauthorized") {
          await say(`@${comment.authorName}, only this project's approvers can start this ticket again, so this reply was not acted on.`);
          continue;
        }
        const retried = await retryExecution(failed.id, `${adapter.externalSystem.toLowerCase()}:${comment.authorName}`);
        if (retried) await say("Starting again: I'll post a new plan for you to approve.");
        break;
      }
    } catch (error) {
      console.error(`Retry replies for execution ${failed.id} failed: ${describeError(error)}`);
    }
  }
};
