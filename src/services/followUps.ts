import { ExecutionFeedback, ExecutionStatus } from "@prisma/client";

import prisma from "../db";
import { sourceControlFor } from "../integrations/sourceControl";
import { ReviewLineComment } from "../integrations/types";
import { EXECUTION_PROMPTS, executionPromptFragment } from "../prompts";
import { describeError } from "../utils/safeError";
import { graphEvent } from "./agentGraph/agentCalls";
import type { RepositoryPolicy } from "./agentGraph/repoPolicy";
import { createFollowUpExecution, RELEASED_FEEDBACK } from "./executionService";
import { commentOnWorkItem } from "./ingestionService";
import type { Finding } from "./sandbox/tools";
import { signed } from "./ticketConversation";

/*
 * Follow-up rounds (roadmap Phase 7, step 4b). Feedback that feedbackIntake.ts
 * stored on an open pull request starts a new execution on the same branch;
 * one round runs at a time per pull request, and what arrives meanwhile goes
 * into the next one.
 */

const ENDED: ExecutionStatus[] = ["COMPLETED", "BLOCKED", "FAILED", "CANCELED"];
// Recorded by pullRequestOutcomes.ts once the PR is merged or closed (not imported: that file imports this one).
const OUTCOME_EVENT = "PULL_REQUEST_OUTCOME";
// Each item is capped when stored (feedbackIntake.ts); this caps a round's prompt.
export const MAX_FEEDBACK_PER_ROUND = 20;
// Rounds per pull request unless Repository.executionPolicy.maxFollowUpRounds says otherwise; a check the agent cannot fix would start one after every push. 20 so people's own review cycles are rarely cut short (chosen 2026-11-23).
export const DEFAULT_MAX_FOLLOW_UP_ROUNDS = 20;
const ROUND_LIMIT_EVENT = "FOLLOW_UP_LIMIT_REACHED";
// Rounds a review bot may start by itself per pull request (executionPolicy.maxBotRounds): each push can make the bot review again, so two agents would otherwise loop (step 10b, 2026-11-26).
export const DEFAULT_MAX_BOT_ROUNDS = 2;
const BOT_ROUND_LIMIT_EVENT = "BOT_ROUND_LIMIT_REACHED";
// Failed or blocked rounds in a row after which their feedback stays handled (executionPolicy.maxFailedRounds): 2 tries the same feedback twice, and a round that fails every time does not restart on each poll (row 80).
export const DEFAULT_MAX_FAILED_ROUNDS = 2;
const FAILED_ROUND_EVENT = "FOLLOW_UP_FAILED_FEEDBACK";

const CONFLICT_EVENT = "PULL_REQUEST_CONFLICT";

/** The note posted when the pull request's branch conflicts with its target. */
export const formatConflictComment = (base: string) =>
  `**This pull request has a merge conflict with \`${base}\`.** I don't resolve conflicts myself: ` +
  `merge \`${base}\` into the branch or rebase it, and fix the conflicting files. Feedback after that works as before.`;

/**
 * Hands a conflict back to the person on the pull request and the ticket,
 * once per commit of the branch: a person's fix moves the branch, and a later
 * conflict is told again. The agent does not resolve conflicts (roadmap Phase 7).
 */
export const handBackConflict = async (
  root: { id: string; repositoryId: string; workItem: Parameters<typeof commentOnWorkItem>[1] },
  sourceControl: Pick<Awaited<ReturnType<typeof sourceControlFor>>, "commentOnPullRequest">,
  number: number,
  conflict: { head: string; base: string },
) => {
  const told = await prisma.executionEvent.count({ where: { executionId: root.id, type: CONFLICT_EVENT, payload: { path: ["head"], equals: conflict.head } } });
  if (told) return false;
  await graphEvent(root.id, CONFLICT_EVENT, conflict);
  const note = formatConflictComment(conflict.base);
  await commentOnWorkItem(root.repositoryId, root.workItem, note).catch((error) =>
    console.error(`Conflict note on the ticket failed for ${root.id}: ${describeError(error)}`),
  );
  await sourceControl.commentOnPullRequest(number, note).catch((error) =>
    console.error(`Conflict note on the pull request failed for ${root.id}: ${describeError(error)}`),
  );
  return true;
};

/** The answer of a round whose every attempt changed nothing: the agent's own last summary (row 106). */
export const formatUnchangedAnswer = (summary: string) =>
  `**I didn't change anything for this feedback.** ${summary.trim()}\n\n` +
  "If you want a change, say what on the pull request or the ticket and I'll start a new round.";

/**
 * Posts that answer on the ticket and the pull request. Without it such a
 * round ended BLOCKED and its feedback ran a second round the same way, and
 * the person never saw the answer (PR #46 rounds 3 and 4, a request to print
 * a token, 2026-12-01).
 */
export const answerUnchangedRound = async (
  round: { id: string; repositoryId: string; workItem: Parameters<typeof commentOnWorkItem>[1] },
  sourceControl: Pick<Awaited<ReturnType<typeof sourceControlFor>>, "commentOnPullRequest"> | undefined,
  number: number | undefined,
  summary: string,
) => {
  const note = formatUnchangedAnswer(summary);
  await commentOnWorkItem(round.repositoryId, round.workItem, note).catch((error) =>
    console.error(`Answer on the ticket failed for ${round.id}: ${describeError(error)}`),
  );
  if (sourceControl && number !== undefined)
    await sourceControl.commentOnPullRequest(number, signed(note)).catch((error) =>
      console.error(`Answer on the pull request failed for ${round.id}: ${describeError(error)}`),
    );
};

/** The note posted once when a pull request has used its rounds. */
export const formatRoundLimitComment = (rounds: number) =>
  (rounds
    ? `**I've made ${rounds} follow-up round${rounds === 1 ? "" : "s"} on this pull request, the limit for this repository.** `
    : "**Follow-up rounds are turned off for this repository.** ") +
  "Over to you: change the branch yourself, or raise `maxFollowUpRounds` in the repository's execution policy and I'll act on the feedback that is waiting.";

export const formatBotRoundLimitComment = (rounds: number) =>
  `**Review bots have started ${rounds} rounds on this pull request, the most this repository allows (\`maxBotRounds\`).** ` +
  "Their new findings wait: ask for changes on the pull request or the ticket and the next round checks them too, or raise `maxBotRounds` in the repository's execution policy.";

/** Rounds of a pull request that no request started: a review bot's findings did (a canceled one does not count, as for maxFollowUpRounds). */
const botStartedRounds = async (rootId: string) => {
  const rounds = await prisma.execution.findMany({ where: { parentExecutionId: rootId, status: { not: "CANCELED" } }, select: { id: true } });
  // What each round started with: a failed round's feedback is released (row 80), so addressedByExecutionId no longer says.
  const created = await prisma.executionEvent.findMany({
    where: { executionId: { in: rounds.map((round) => round.id) }, type: "FOLLOW_UP_CREATED" },
    select: { executionId: true, payload: true },
  });
  const requests = new Set(
    (await prisma.executionFeedback.findMany({ where: { executionId: rootId, requestsChanges: true }, select: { id: true } })).map((item) => item.id),
  );
  const byRequest = new Set(
    created.filter((event) => ((event.payload as { feedbackIds?: string[] } | null)?.feedbackIds ?? []).some((id) => requests.has(id))).map((event) => event.executionId),
  );
  return rounds.filter((round) => !byRequest.has(round.id)).length;
};

export const formatFailedRoundsComment = (inARow: number) =>
  `**The last ${inARow} follow-up round${inARow === 1 ? "" : "s"} on this pull request failed or ${inARow === 1 ? "was" : "were"} blocked, so I've stopped retrying the feedback ${inARow === 1 ? "it" : "they"} carried.** ` +
  "Over to you: ask again on the pull request or the ticket and I'll start a new round, or raise `maxFailedRounds` in the repository's execution policy.";

/**
 * A round that failed or was blocked before a person approved its change gives its feedback back,
 * so the next poll carries it again (row 80), until maxFailedRounds such rounds in a row; then the
 * PR and the ticket are told once. Only a pull request's latest round: an older one was followed by
 * others. A round whose change was approved failed while publishing, which tells the person what to
 * do and may already have pushed, so it keeps its feedback.
 */
export const releaseFailedRounds = async () => {
  const failed = await prisma.execution.findMany({
    where: {
      parentExecutionId: { not: null },
      status: { in: ["FAILED", "BLOCKED"] },
      approvals: { none: { type: "PUBLISH", status: "APPROVED" } },
      events: { none: { type: FAILED_ROUND_EVENT } },
    },
    select: { id: true, parentExecutionId: true },
  });
  let released = 0;
  for (const round of failed)
    try {
      // Newest first; a canceled round neither counts nor ends the run of failures.
      const rounds = await prisma.execution.findMany({
        where: { parentExecutionId: round.parentExecutionId, status: { not: "CANCELED" } },
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true },
      });
      if (rounds[0]?.id !== round.id) {
        await graphEvent(round.id, FAILED_ROUND_EVENT, { released: 0, superseded: true });
        continue;
      }
      const ended = rounds.findIndex((other) => other.status !== "FAILED" && other.status !== "BLOCKED");
      const inARow = ended === -1 ? rounds.length : ended;
      const root = await prisma.execution.findUniqueOrThrow({
        where: { id: round.parentExecutionId as string },
        include: { repository: true, workItem: true, artifacts: { where: { type: "PULL_REQUEST" }, orderBy: { createdAt: "asc" }, take: 1 } },
      });
      const limit = (root.repository.executionPolicy as RepositoryPolicy | null)?.maxFailedRounds ?? DEFAULT_MAX_FAILED_ROUNDS;
      if (inARow < limit) {
        const { count } = await prisma.executionFeedback.updateMany({ where: { addressedByExecutionId: round.id }, data: RELEASED_FEEDBACK });
        await graphEvent(round.id, FAILED_ROUND_EVENT, { released: count, inARow, limit });
        released += count;
        continue;
      }
      await graphEvent(round.id, FAILED_ROUND_EVENT, { released: 0, inARow, limit });
      const note = formatFailedRoundsComment(inARow);
      await commentOnWorkItem(root.repositoryId, root.workItem, note).catch((error) =>
        console.error(`Failed rounds note on the ticket failed for ${root.id}: ${describeError(error)}`),
      );
      const number = (root.artifacts[0]?.metadata as { number?: unknown } | null)?.number;
      if (typeof number === "number")
        await (await sourceControlFor(root.repository)).commentOnPullRequest(number, note).catch((error) =>
          console.error(`Failed rounds note on the pull request failed for ${root.id}: ${describeError(error)}`),
        );
    } catch (error) {
      console.error(`Feedback of failed round ${round.id} was not released: ${describeError(error)}`);
    }
  return released;
};

const quote = (text: string) =>
  text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

const describeLineComment = (comment: ReviewLineComment) =>
  [
    `On ${comment.path} line ${comment.startLine && comment.startLine !== comment.line ? `${comment.startLine}-` : ""}${comment.line}${comment.outdated ? " (outdated)" : ""}, the diff the reviewer saw:`,
    quote(comment.code),
    "Their comment:",
    quote(comment.body),
  ].join("\n");

/** Who gave a piece of feedback and where: a person on the PR or ticket, or a check that failed. */
const origin = (item: Pick<ExecutionFeedback, "source" | "author"> & { fromBot?: boolean }) =>
  item.source === "CI_CHECK"
    ? `the check "${item.author}" on the pull request's latest commit`
    : item.fromBot
      ? `the review bot ${item.author} on the pull request`
      : `${item.author || "unknown"} on the ${item.source === "PR_REVIEW" ? "pull request" : "ticket"}`;

type DescribedFeedback = Pick<ExecutionFeedback, "source" | "author" | "body" | "comments" | "requestsChanges"> & { fromBot?: boolean };

/** The feedback as the agent reads it: every line of people's text and of check output is quoted, so none of it can pass for an instruction. */
export const describeFeedback = (items: DescribedFeedback[]) =>
  items
    .map((item, index) => {
      const comments = Array.isArray(item.comments) ? (item.comments as unknown as ReviewLineComment[]) : [];
      return [
        `Feedback ${index + 1} (${item.fromBot ? "finding" : item.requestsChanges ? "request" : "context"}), from ${origin(item)}:`,
        item.body.trim() ? quote(item.body.trim()) : "",
        ...comments.map(describeLineComment),
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");

/**
 * The test files the pull request changed before this round, as the round's
 * prompts list them: the reviewer and the failure analysis otherwise judge
 * them as the repository's locked tests (dynamic-csv PR #17, round c106c31f).
 */
export const describeOwnTests = (changes: { status: string; file: string }[]) =>
  changes
    .map((change) =>
      change.status === "A"
        ? `- ${change.file}: added by this pull request`
        : change.status === "D"
          ? `- ${change.file}: deleted by this pull request`
          : `- ${change.file}: was there before the pull request, which added or changed lines in it; only the lines it had before are locked`,
    )
    .join("\n") || "- none: every test file is as it was before the pull request";

/** A round's feedback in the order its ticket numbers it; the id breaks ties so the tools number findings alike. */
export const roundFeedback = (executionId: string) =>
  prisma.executionFeedback.findMany({
    where: { addressedByExecutionId: executionId },
    orderBy: [{ writtenAt: "asc" }, { id: "asc" }],
  });

const findingLocation = (item: ExecutionFeedback): Finding["location"] => {
  const comment = (item.comments as unknown as ReviewLineComment[] | null)?.[0];
  if (!comment?.path) return undefined;
  // An outdated comment's line may point elsewhere now: the whole file stands for it.
  return comment.outdated || !comment.line ? { path: comment.path } : { path: comment.path, start: comment.startLine ?? comment.line, end: comment.line };
};

const UNANSWERED = "The agent did not answer it.";

/** The answer an earlier attempt stored, for an attempt that continues from its change (row 101). */
const storedAnswer = (item: ExecutionFeedback): Finding["answer"] => {
  const verdict = (Object.keys(VERDICTS) as Array<keyof typeof VERDICTS>).find((key) => VERDICTS[key] === item.verdict);
  if (!verdict || !item.verdictNote || item.verdictNote === UNANSWERED) return undefined;
  const test = /\(test: (.+)\)$/.exec(item.verdictNote)?.[1];
  return {
    verdict,
    reason: test ? item.verdictNote.slice(0, -` (test: ${test})`.length) : item.verdictNote,
    ...(verdict === "fixed" ? { test, command: item.testCommand ?? undefined } : {}),
  };
};

/**
 * The review bots' findings of a round, numbered as its ticket shows them, for answer_finding (step 10).
 * With `keptAnswers` (the attempt keeps the last one's change) the answers given to that change stay.
 */
export const roundFindings = async (executionId: string, keptAnswers = false): Promise<Finding[]> =>
  (await roundFeedback(executionId)).flatMap((item, index) => {
    if (!item.fromBot) return [];
    const answer = keptAnswers ? storedAnswer(item) : undefined;
    return [{ number: index + 1, feedbackId: item.id, location: findingLocation(item), ...(answer ? { answer } : {}) }];
  });

/** The kept answers, told to the attempt that continues from their change. */
export const describeKeptAnswers = (findings: Finding[] = []) => {
  const kept = findings.filter((finding) => finding.answer);
  return kept.length
    ? [
        "Your answers to the findings are kept with the change; call answer_finding again only to change one:",
        ...kept.map(({ number, answer }) => `- Feedback ${number}: ${answer?.verdict}${answer?.test ? ` (test: ${answer.test})` : ""}. ${answer?.reason}`),
      ].join("\n")
    : "";
};

const VERDICTS = { fixed: "FIXED", not_changed: "NOT_CHANGED", needs_decision: "NEEDS_DECISION" } as const;

/** Stores the attempt's answers; a finding left unanswered is a person's decision. Each attempt replaces the last one's (one on a kept change starts with them). */
export const saveFindingAnswers = async (findings: Finding[] = []) => {
  for (const finding of findings)
    await prisma.executionFeedback.update({
      where: { id: finding.feedbackId },
      data: finding.answer
        ? {
            verdict: VERDICTS[finding.answer.verdict],
            verdictNote: finding.answer.test ? `${finding.answer.reason} (test: ${finding.answer.test})` : finding.answer.reason,
            testCommand: finding.answer.command ?? null,
          }
        : { verdict: "NEEDS_DECISION", verdictNote: UNANSWERED, testCommand: null },
    });
};

/** A round with findings and no change can end with its answers only when none says "fixed" and every one was answered. */
export const onlyAnswers = (findings: Finding[] = []) =>
  findings.length > 0 && findings.every((finding) => finding.answer && finding.answer.verdict !== "fixed");

const VERDICT_WORDS: Record<string, string> = {
  FIXED: "Fixed",
  NOT_CHANGED: "Not changed",
  NEEDS_DECISION: "Needs a person's decision",
};

/**
 * A round's answers to the review bots' findings, for the person deciding on
 * its change: before, they reached the pull request only after the push, so
 * the change was approved without them (row 81). A "fixed" that is left was
 * run without the change by verification, and failed (unprovenFindingTests).
 */
export const describeFindingAnswers = async (roundId: string) => {
  const findings = await prisma.executionFeedback.findMany({
    where: { addressedByExecutionId: roundId, fromBot: true, verdict: { not: null } },
    orderBy: [{ writtenAt: "asc" }, { id: "asc" }],
  });
  if (!findings.length) return "";
  return [
    "**Answers to the review bot's findings** (posted in each finding's thread once the change is pushed):",
    ...findings.map((finding) => {
      const comment = (Array.isArray(finding.comments) ? (finding.comments as unknown as ReviewLineComment[]) : [])[0];
      const where = comment ? `${comment.path} line ${comment.line}` : "review";
      const note = (finding.verdictNote ?? "").trim().replace(/([^.])$/, "$1.");
      const shown = finding.verdict === "FIXED" ? " Its test fails without this change and passes with it." : "";
      return `- ${VERDICT_WORDS[finding.verdict as string] ?? finding.verdict}: ${finding.author}'s finding on ${where}. ${note}${shown}`.trim();
    }),
  ].join("\n");
};

/** The reply in a finding's thread: the verdict and its reason. */
export const formatFindingReply = (verdict: string, note: string | null, pushed: boolean) =>
  `**${VERDICT_WORDS[verdict] ?? verdict}${verdict === "FIXED" && pushed ? " in the commit pushed for this round" : ""}.** ${note ?? ""}`.trim();

/**
 * Posts each answered finding of a round in its thread, and a summary on the
 * pull request and the ticket, once (`repliedAt`). `pushed`: the round's
 * commit is on the branch; a round that changed nothing says so.
 */
export const replyToFindings = async (
  round: { id: string; repositoryId: string; workItem: Parameters<typeof commentOnWorkItem>[1] },
  sourceControl: Pick<Awaited<ReturnType<typeof sourceControlFor>>, "commentOnPullRequest" | "replyToReviewComment">,
  number: number,
  pushed: boolean,
) => {
  const findings = await prisma.executionFeedback.findMany({
    where: { addressedByExecutionId: round.id, fromBot: true, verdict: { not: null }, repliedAt: null },
    orderBy: [{ writtenAt: "asc" }, { id: "asc" }],
  });
  if (!findings.length) return 0;
  const lines: string[] = [];
  const sent: string[] = [];
  for (const finding of findings) {
    const reply = signed(formatFindingReply(finding.verdict as string, finding.verdictNote, pushed));
    const comment = (Array.isArray(finding.comments) ? (finding.comments as unknown as ReviewLineComment[]) : [])[0];
    // A failed reply stays unsent, so the next PR poll tries it again (retryFindingReplies).
    const ok = !comment?.id || (await sourceControl.replyToReviewComment(number, comment.id, reply).then(() => true, (error) => {
      console.error(`Reply to finding ${finding.id} failed: ${describeError(error)}`);
      return false;
    }));
    if (!ok) continue;
    sent.push(finding.id);
    const where = comment ? `${comment.path} line ${comment.line}` : "review";
    lines.push(`- ${VERDICT_WORDS[finding.verdict as string] ?? finding.verdict}: ${finding.author}'s finding on ${where}. ${finding.verdictNote ?? ""}`.trim());
  }
  if (!sent.length) return 0;
  await prisma.executionFeedback.updateMany({ where: { id: { in: sent } }, data: { repliedAt: new Date() } });
  const summary = [
    pushed
      ? `**My answers to the review bot's findings** (the fixes are in the commit pushed for this round):`
      : `**My answers to the review bot's findings.** None needed a change, so nothing was pushed:`,
    ...lines,
  ].join("\n");
  await commentOnWorkItem(round.repositoryId, round.workItem, summary).catch((error) =>
    console.error(`Findings summary on the ticket failed for ${round.id}: ${describeError(error)}`),
  );
  await sourceControl.commentOnPullRequest(number, signed(summary)).catch((error) =>
    console.error(`Findings summary on the pull request failed for ${round.id}: ${describeError(error)}`),
  );
  return sent.length;
};

/** Posts the answers of a pull request's finished rounds that failed to post before; a round waiting for publish approval is not finished. */
export const retryFindingReplies = async (
  rootId: string,
  sourceControl: Parameters<typeof replyToFindings>[1],
  number: number,
) => {
  const unsent = await prisma.executionFeedback.findMany({
    where: { executionId: rootId, fromBot: true, verdict: { not: null }, repliedAt: null, addressedByExecutionId: { not: null } },
    select: { addressedByExecutionId: true },
    distinct: ["addressedByExecutionId"],
  });
  if (!unsent.length) return;
  const rounds = await prisma.execution.findMany({
    where: { id: { in: unsent.map((row) => row.addressedByExecutionId as string) }, parentExecutionId: rootId, status: "COMPLETED" },
    include: { workItem: true, artifacts: { where: { type: "PULL_REQUEST" }, take: 1 } },
  });
  for (const round of rounds) await replyToFindings(round, sourceControl, number, round.artifacts.length > 0);
};

/** A follow-up round's ticket: the ticket, then the feedback it addresses. Every prompt of the run reads it. */
export const followUpTicket = async (
  execution: { id: string; parentExecutionId: string | null; createdAt: Date },
  ticket: string,
  ownTests: { status: string; file: string }[] = [],
) => {
  if (!execution.parentExecutionId) return { ticket };
  const feedback = await roundFeedback(execution.id);
  const round = await prisma.execution.count({
    where: { parentExecutionId: execution.parentExecutionId, createdAt: { lte: execution.createdAt } },
  });
  const note = executionPromptFragment("followUp", { round: String(round), ownTests: describeOwnTests(ownTests), feedback: describeFeedback(feedback) });
  return { ticket: `${ticket}\n\n${note}`, followUpPrompt: EXECUTION_PROMPTS.followUp };
};

/** What a round addresses, as the ticket and the pull request are told. */
export const formatFollowUpComment = (round: number, items: (Pick<ExecutionFeedback, "source" | "author" | "body" | "requestsChanges"> & { fromBot?: boolean })[]) =>
  [
    `**Working on your feedback (round ${round}).** I'll change the pull request's branch and ask you to approve the new diff before pushing it.`,
    // A set: the same check failing on two commits is one line.
    ...new Set(
      items
        .filter((item) => item.requestsChanges)
        .map((item) =>
          item.source === "CI_CHECK"
            ? `- The check "${item.author}" failed on the latest commit.`
            : `- ${origin(item)}: ${item.body.trim().split("\n")[0].slice(0, 200) || "line comments"}`,
        ),
    ),
    // A bot's text is not repeated: one line per bot with its count of findings.
    ...[...items.filter((item) => item.fromBot).reduce((bots, item) => bots.set(item.author, (bots.get(item.author) ?? 0) + 1), new Map<string, number>())].map(
      ([author, count]) => `- ${count} finding${count === 1 ? "" : "s"} from the review bot ${author}: I'll check each one and answer it in its thread.`,
    ),
  ].join("\n");

/**
 * Starts a round for every pull request that has feedback asking for changes
 * and no round running. The pull request must still be open on the host:
 * feedback can be stored before the poll that records a merge. A listed review
 * bot's findings start one by themselves only where the repository allows it
 * (executionPolicy.botRoundsStart), up to maxBotRounds per pull request.
 */
export const startFollowUps = async () => {
  await releaseFailedRounds();
  const roots = await prisma.execution.findMany({
    where: {
      parentExecutionId: null,
      status: "COMPLETED",
      branchName: { not: null },
      artifacts: { some: { type: "PULL_REQUEST" } },
      events: { none: { type: OUTCOME_EVENT } },
      feedback: { some: { addressedByExecutionId: null, OR: [{ requestsChanges: true }, { fromBot: true }] } },
      followUps: { none: { status: { notIn: ENDED } } },
    },
    include: {
      repository: true,
      workItem: true,
      artifacts: { where: { type: "PULL_REQUEST" }, orderBy: { createdAt: "asc" }, take: 1 },
      feedback: { where: { addressedByExecutionId: null }, orderBy: { writtenAt: "asc" }, take: MAX_FEEDBACK_PER_ROUND },
      // Counted apart from the 20 above, so a request behind many findings still counts as one.
      _count: { select: { feedback: { where: { addressedByExecutionId: null, requestsChanges: true } } } },
    },
  });
  let started = 0;
  for (const root of roots)
    try {
      const number = (root.artifacts[0]?.metadata as { number?: unknown } | null)?.number;
      if (typeof number !== "number" || !root.branchName) continue;
      const policy = root.repository.executionPolicy as RepositoryPolicy | null;
      // Only findings wait: a bot starts the round, if this repository lets it (off by default).
      const byBot = !root._count.feedback;
      if (byBot && !policy?.botRoundsStart) continue;
      const sourceControl = await sourceControlFor(root.repository);
      if ((await sourceControl.pullRequestOutcome(number)).state !== "OPEN") continue;
      // Every round that ran counts, failed or blocked ones too (each was paid for); a canceled one does not.
      const rounds = await prisma.execution.count({ where: { parentExecutionId: root.id, status: { not: "CANCELED" } } });
      const limit = policy?.maxFollowUpRounds ?? DEFAULT_MAX_FOLLOW_UP_ROUNDS;
      if (rounds >= limit) {
        // Once per count of rounds: raising the limit and using it up again hands back again.
        const told = await prisma.executionEvent.count({ where: { executionId: root.id, type: ROUND_LIMIT_EVENT, payload: { path: ["rounds"], equals: rounds } } });
        if (told) continue;
        await graphEvent(root.id, ROUND_LIMIT_EVENT, { rounds, limit });
        const note = formatRoundLimitComment(rounds);
        await commentOnWorkItem(root.repositoryId, root.workItem, note).catch((error) =>
          console.error(`Round limit note on the ticket failed for ${root.id}: ${describeError(error)}`),
        );
        await sourceControl.commentOnPullRequest(number, note).catch((error) =>
          console.error(`Round limit note on the pull request failed for ${root.id}: ${describeError(error)}`),
        );
        continue;
      }
      if (byBot) {
        const botRounds = await botStartedRounds(root.id);
        if (botRounds >= (policy?.maxBotRounds ?? DEFAULT_MAX_BOT_ROUNDS)) {
          const told = await prisma.executionEvent.count({ where: { executionId: root.id, type: BOT_ROUND_LIMIT_EVENT, payload: { path: ["rounds"], equals: botRounds } } });
          if (told) continue;
          await graphEvent(root.id, BOT_ROUND_LIMIT_EVENT, { rounds: botRounds, limit: policy?.maxBotRounds ?? DEFAULT_MAX_BOT_ROUNDS });
          const note = formatBotRoundLimitComment(botRounds);
          await commentOnWorkItem(root.repositoryId, root.workItem, note).catch((error) =>
            console.error(`Bot round limit note on the ticket failed for ${root.id}: ${describeError(error)}`),
          );
          await sourceControl.commentOnPullRequest(number, note).catch((error) =>
            console.error(`Bot round limit note on the pull request failed for ${root.id}: ${describeError(error)}`),
          );
          continue;
        }
      }
      const head = await sourceControl.branchHead(root.branchName);
      const created = await createFollowUpExecution(root, root.feedback.map((item) => item.id), head);
      if (!created) continue;
      started++;
      const note = formatFollowUpComment(created.round, root.feedback);
      await commentOnWorkItem(root.repositoryId, root.workItem, note).catch((error) =>
        console.error(`Follow-up note on the ticket failed for ${created.execution.id}: ${describeError(error)}`),
      );
      await sourceControl.commentOnPullRequest(number, note).catch((error) =>
        console.error(`Follow-up note on the pull request failed for ${created.execution.id}: ${describeError(error)}`),
      );
    } catch (error) {
      console.error(`Follow-up for execution ${root.id} failed to start: ${describeError(error)}`);
    }
  return started;
};
