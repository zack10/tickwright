import { ExternalSystem } from "@prisma/client";
import fs from "node:fs/promises";
import path from "node:path";

import { config } from "../config";
import prisma, { json } from "../db";
import { sourceControlFor } from "../integrations/sourceControl";
import { getTrackerAdapterForSystem, trackerFor } from "../integrations/trackerRegistry";
import { describeError } from "../utils/safeError";
import { hashSnapshot } from "./executionService";
import { collectCheckFeedback, collectReviewFeedback } from "./feedbackIntake";
import { handBackConflict, retryFindingReplies, startFollowUps } from "./followUps";

export const OUTCOME_EVENT = "PULL_REQUEST_OUTCOME";
// shortcut: PRs left open longer than this are never recorded; raise it if teams review that slowly.
const WATCH_DAYS = 90;
const MAX_LISTED_FILES = 50;

/**
 * Each file's added and removed lines. Hunk headers, index lines and
 * context differ between our git diff and a host's rendering of the same
 * change, so only what changed is compared.
 */
export const changedLines = (diff: string) => {
  const files = new Map<string, string[]>();
  let lines: string[] | undefined;
  for (const line of diff.split(/\r?\n/)) {
    const header = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (header) {
      lines = [];
      files.set(header[1], lines);
    } else if (!lines || line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    // Binary patches are rendered differently by each tool; that the file changed is what counts.
    else if (line.startsWith("Binary files ") || line === "GIT binary patch") lines.push("<binary>");
    else if (line.startsWith("+") || line.startsWith("-")) lines.push(line);
  }
  return files;
};

/** The files whose changes differ between what was published and what was merged. */
export const filesChangedByPerson = (published: string, merged: string) => {
  const before = changedLines(published);
  const after = changedLines(merged);
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => (before.get(file) ?? []).join("\n") !== (after.get(file) ?? []).join("\n"))
    .sort();
};

/**
 * A pull request closed and then opened again (or merged) is read again: its CLOSED outcome is kept under another
 * type, so every poll that skips recorded outcomes reads it and its merge is recorded (row 107:
 * dynamic-csv #41 was closed only to keep main clean, reopened and merged, and still read CLOSED).
 */
export const reopenClosedPullRequests = async () => {
  const closed = await prisma.executionEvent.findMany({
    where: {
      type: OUTCOME_EVENT,
      payload: { path: ["state"], equals: "CLOSED" },
      createdAt: { gte: new Date(Date.now() - WATCH_DAYS * 86_400_000) },
      execution: { parentExecutionId: null },
    },
    include: { execution: { include: { repository: true } } },
  });
  for (const event of closed)
    try {
      const number = (event.payload as { pullRequest?: unknown }).pullRequest;
      if (typeof number !== "number") continue;
      const sourceControl = await sourceControlFor(event.execution.repository);
      // Open again, or reopened and merged between two polls (#41): the outcome loop then records it afresh.
      if ((await sourceControl.pullRequestOutcome(number)).state === "CLOSED") continue;
      await prisma.$transaction(async (tx) => {
        const moved = await tx.executionEvent.updateMany({ where: { id: event.id, type: OUTCOME_EVENT }, data: { type: `${OUTCOME_EVENT}_REOPENED` } });
        if (!moved.count) return;
        const latest = await tx.executionEvent.findFirst({ where: { executionId: event.executionId }, orderBy: { sequence: "desc" }, select: { sequence: true } });
        await tx.executionEvent.create({
          data: {
            executionId: event.executionId,
            sequence: (latest?.sequence ?? 0) + 1,
            type: "PULL_REQUEST_REOPENED",
            payload: json({ pullRequest: number }),
            correlationId: event.execution.correlationId,
          },
        });
      });
    } catch (error) {
      console.error(`Reopened pull request check failed for execution ${event.executionId}: ${describeError(error)}`);
    }
};

/**
 * Whether the merge closed the ticket, for a tracker whose tickets a merge closes; undefined for other
 * trackers. Read, not assumed: the issue stays open if the closing line was removed from the description.
 * A failed read is logged and left out, so it never stops the outcome being recorded.
 */
const closedTicketEvent = async (repositoryId: string, workItem: { externalSystem: ExternalSystem; externalId: string } | null) => {
  if (!workItem) return;
  try {
    const tracker = await trackerFor(repositoryId, workItem.externalSystem);
    if (!tracker?.adapter.closing) return;
    const closed = await tracker.adapter.closing.isClosed(tracker.config, workItem.externalId);
    return { type: closed ? "TICKET_CLOSED" : "TICKET_STILL_OPEN", payload: { issue: workItem.externalId } };
  } catch (error) {
    console.error(`Ticket state of ${workItem.externalId} could not be read: ${describeError(error)}`);
  }
};

/** Records what happened to the agent's pull requests that were merged or closed since the last check. */
export const recordPullRequestOutcomes = async () => {
  await reopenClosedPullRequests();
  const executions = await prisma.execution.findMany({
    where: {
      // A follow-up round shares its root's pull request; the root records it.
      parentExecutionId: null,
      status: "COMPLETED",
      completedAt: { gte: new Date(Date.now() - WATCH_DAYS * 86_400_000) },
      artifacts: { some: { type: "PULL_REQUEST" } },
      events: { none: { type: OUTCOME_EVENT } },
    },
    include: {
      repository: true,
      workItem: true,
      artifacts: { where: { type: { in: ["PULL_REQUEST", "DIFF"] } }, orderBy: { createdAt: "desc" } },
      // Rounds that pushed a commit; one that only answered findings changed nothing.
      _count: { select: { followUps: { where: { status: "COMPLETED", artifacts: { some: { type: "PULL_REQUEST" } } } } } },
    },
    orderBy: { completedAt: "asc" },
    take: 50,
  });
  for (const execution of executions)
    try {
      const pr = execution.artifacts.find((artifact) => artifact.type === "PULL_REQUEST");
      const number = (pr?.metadata as { number?: unknown } | null)?.number;
      if (typeof number !== "number") continue;
      const sourceControl = await sourceControlFor(execution.repository);
      const outcome = await sourceControl.pullRequestOutcome(number);
      if (outcome.state === "OPEN") {
        await collectReviewFeedback(execution, sourceControl, number);
        if (execution.branchName) await collectCheckFeedback(execution, sourceControl, await sourceControl.branchHead(execution.branchName));
        if (outcome.conflict) await handBackConflict(execution, sourceControl, number, outcome.conflict);
        await retryFindingReplies(execution.id, sourceControl, number);
        continue;
      }

      // A host closes a linked issue a moment after the merge, and an outcome is recorded once: read a fresh merge next time.
      const closesTicket = execution.workItem && getTrackerAdapterForSystem(execution.workItem.externalSystem)?.closing;
      if (closesTicket && outcome.state === "MERGED" && outcome.closedAt && Date.now() - outcome.closedAt.getTime() < 60_000) continue;

      // The newest DIFF is the one publish approved and pushed.
      const published = execution.artifacts.find((artifact) => artifact.type === "DIFF");
      const publishedDiff = published ? await fs.readFile(published.storagePath, "utf8").catch(() => undefined) : undefined;
      const followUpRounds = execution._count.followUps;
      // shortcut: after follow-up commits the published change is several diffs on moving bases, so it is not compared; combine them with git to compare.
      const personChanged =
        outcome.diff !== undefined && publishedDiff !== undefined && !followUpRounds ? filesChangedByPerson(publishedDiff, outcome.diff) : undefined;
      let mergedPath: string | undefined;
      if (outcome.diff !== undefined) {
        await fs.mkdir(config.artifactRoot, { recursive: true });
        mergedPath = path.resolve(config.artifactRoot, `${execution.id}.merged.diff`);
        await fs.writeFile(mergedPath, outcome.diff, "utf8");
      }
      const payload = {
        pullRequest: number,
        state: outcome.state,
        closedAt: outcome.closedAt?.toISOString(),
        // null: merged, but the merged or published diff could not be read, so it is unknown.
        mergedAsWritten: outcome.state === "MERGED" ? (personChanged ? personChanged.length === 0 : null) : false,
        filesChangedByPerson: personChanged?.slice(0, MAX_LISTED_FILES),
        filesChangedByPersonCount: personChanged?.length,
        followUpRounds,
      };
      const ticketEvent = outcome.state === "MERGED" ? await closedTicketEvent(execution.repositoryId, execution.workItem) : undefined;
      await prisma.$transaction(async (tx) => {
        if (mergedPath && outcome.diff !== undefined)
          await tx.artifact.create({
            data: {
              executionId: execution.id,
              type: "MERGED_DIFF",
              name: `PR #${number} as merged`,
              storagePath: mergedPath,
              sha256: hashSnapshot(outcome.diff),
              metadata: { pullRequest: number },
            },
          });
        const latest = await tx.executionEvent.findFirst({
          where: { executionId: execution.id },
          orderBy: { sequence: "desc" },
          select: { sequence: true },
        });
        await tx.executionEvent.create({
          data: {
            executionId: execution.id,
            sequence: (latest?.sequence ?? 0) + 1,
            type: OUTCOME_EVENT,
            payload: json(payload),
            correlationId: execution.correlationId,
          },
        });
        if (ticketEvent)
          await tx.executionEvent.create({
            data: {
              executionId: execution.id,
              sequence: (latest?.sequence ?? 0) + 2,
              type: ticketEvent.type,
              payload: json(ticketEvent.payload),
              correlationId: execution.correlationId,
            },
          });
      });
    } catch (error) {
      console.error(`Pull request outcome check failed for execution ${execution.id}: ${describeError(error)}`);
    }
  // After the outcomes, so a PR merged since the last poll gets no round.
  await startFollowUps();
};

let timer: NodeJS.Timeout | null = null;
let checking = false;
const tick = async () => {
  if (checking) return;
  checking = true;
  try {
    await recordPullRequestOutcomes();
  } catch (error) {
    // A DB outage must not become an unhandled rejection (process exit).
    console.error(`Pull request outcome polling failed: ${describeError(error)}`);
  } finally {
    checking = false;
  }
};
export const startPullRequestOutcomePolling = () => {
  void tick();
  timer = setInterval(() => void tick(), config.pullRequestPollIntervalMs);
  timer.unref();
};
export const stopPullRequestOutcomePolling = () => {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
};
