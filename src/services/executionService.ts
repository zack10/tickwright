import { ApprovalType, ExecutionStatus, Prisma } from "@prisma/client";
import crypto from "crypto";
import { config } from "../config";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { chosenWith, RunModels } from "../utils/agentConfig";
import { DecisionAnswers, readDecisions, settleDecisions } from "./planDecisions";

const json = (value: unknown) => value as Prisma.InputJsonValue;
/** The run's own models as stored: nothing when every step uses the project's. */
const modelsData = (stored: unknown, change?: RunModels) => {
  const models = chosenWith(stored, change);
  return { models: Object.keys(models).length ? json(models) : Prisma.DbNull };
};
export const hashSnapshot = (value: unknown) =>
  crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

const event = async (
  tx: Prisma.TransactionClient,
  executionId: string,
  type: string,
  payload: unknown,
  correlationId: string,
) => {
  const latest = await tx.executionEvent.findFirst({
    where: { executionId },
    orderBy: { sequence: "desc" },
    select: { sequence: true },
  });
  await tx.executionEvent.create({
    data: {
      executionId,
      sequence: (latest?.sequence ?? 0) + 1,
      type,
      payload: json(payload),
      correlationId,
    },
  });
};

export const ENDED: ExecutionStatus[] = ["COMPLETED", "BLOCKED", "FAILED", "CANCELED"];

/**
 * Ends an execution in any state that is not already final. A running step
 * notices it (isCanceled) and stops; what the run left behind is removed by
 * the environment sweep. An eval stopped by hand left runs spending on the
 * server with nobody grading them (2026-11-16).
 */
/** Cancels inside `tx` if the execution is still in one of `from`; false when it had moved on. */
const cancelIn = async (
  tx: Prisma.TransactionClient,
  execution: { id: string; status: ExecutionStatus; correlationId: string },
  actor: string,
  reason: string | undefined,
  from: Prisma.EnumExecutionStatusFilter<"Execution">,
) => {
  const moved = await tx.execution.updateMany({
    where: { id: execution.id, status: from },
    data: {
      status: "CANCELED",
      lastError: `Canceled: ${reason ?? "No reason supplied"}`,
      completedAt: new Date(),
      leaseUntil: null,
    },
  });
  if (moved.count !== 1) return false;
  await tx.approval.updateMany({
    where: { executionId: execution.id, status: "PENDING" },
    data: { status: "REJECTED", actor, comment: "Execution canceled", decidedAt: new Date() },
  });
  await event(tx, execution.id, "EXECUTION_CANCELED", { from: execution.status, actor, reason: reason ?? null }, execution.correlationId);
  return true;
};

export const cancelExecution = async (executionId: string, actor: string, reason?: string) =>
  prisma.$transaction(async (tx) => {
    const execution = await tx.execution.findUnique({ where: { id: executionId } });
    if (!execution) throw AppError.notFound("Execution not found");
    if (!(await cancelIn(tx, execution, actor, reason, { notIn: ENDED })))
      throw AppError.conflict(`Execution has already ended (${execution.status})`);
    return tx.execution.findUniqueOrThrow({ where: { id: executionId } });
  });

// No change has been built yet: an edit of the ticket replaces these (row 96). From RUNNING on, the change finishes.
const NOT_STARTED: ExecutionStatus[] = ["INGESTED", "PLANNING", "AWAITING_PLAN_APPROVAL", "QUEUED"];

export const isCanceled = async (executionId: string) =>
  (await prisma.execution.count({ where: { id: executionId, status: "CANCELED" } })) > 0;

/** Thrown inside a run when its execution was canceled: the run stops and is not retried. */
export class ExecutionCanceledError extends Error {
  constructor(executionId: string) {
    super(`Execution ${executionId} was canceled`);
  }
}

const defaultBudget = () => ({
  maxAttempts: 3,
  maxChangedFiles: 20,
  maxDurationSeconds: config.executionMaxDurationSeconds,
  maxTokens: config.executionMaxTokens,
});

/** Where a new run of a repository belongs now, and its budget: the run it follows or the poll that found its ticket may know the project it was in before. */
const placeOf = async (tx: Prisma.TransactionClient, { repositoryId, projectId }: { repositoryId: string; projectId: string }) => {
  // A move to another project (repositoryMove.ts) waits for this run, or has ended and is read here.
  await tx.$queryRaw`SELECT id FROM "Repository" WHERE id = ${repositoryId} FOR SHARE`;
  const repository = await tx.repository.findUnique({ where: { id: repositoryId }, select: { projectId: true, executionPolicy: true, project: { select: { monthlyTokens: true } } } });
  const policy = (repository?.executionPolicy ?? {}) as { maxRunTokens?: unknown };
  // With a monthly allowance a run has no smaller limit of its own: only one that alone uses a whole month's tokens is stopped.
  const maxTokens = repository?.project?.monthlyTokens ?? (typeof policy.maxRunTokens === "number" ? policy.maxRunTokens : config.executionMaxTokens);
  return { projectId: repository?.projectId ?? projectId, budget: { ...defaultBudget(), maxTokens } };
};

/** The ticket an execution works on: its own copy, or the work item's for a row made before the copy existed. */
export const ticketOf = (execution: { ticketTitle: string | null; ticketDescription: string | null; workItem: { title: string; description: string | null } }) =>
  execution.ticketTitle !== null
    ? { title: execution.ticketTitle, description: execution.ticketDescription }
    : { title: execution.workItem.title, description: execution.workItem.description };

export const createExecution = async (input: {
  projectId: string;
  workItemId: string;
  repositoryId: string;
  revisionHash: string;
  // The text this revision has; kept on the execution, since polling overwrites the work item's (row 97).
  ticket: { title: string; description: string | null };
  // From the ticket's labels (taskTypes.ts); null when no label decided it.
  taskType: string | null;
}): Promise<CreatedExecution> => {
  const idempotencyKey = `${input.workItemId}:${input.revisionHash}`;
  const existing = await prisma.execution.findUnique({
    where: { idempotencyKey },
  });
  if (existing) return { execution: existing };
  return prisma.$transaction(async (tx): Promise<CreatedExecution> => {
    // One live execution per ticket: polls and the API take the work item's row in turn (row 96).
    await tx.$queryRaw`SELECT id FROM "WorkItem" WHERE id = ${input.workItemId} FOR UPDATE`;
    const live = await tx.execution.findFirst({
      where: { workItemId: input.workItemId, parentExecutionId: null, status: { notIn: ENDED } },
      include: { workItem: true },
      orderBy: { createdAt: "desc" },
    });
    let replaced: CreatedExecution["replaced"];
    if (live) {
      const before = ticketOf(live);
      // Same text, new version (Trello's counts label names): nothing to plan again.
      if (before.title === input.ticket.title && (before.description ?? "") === (input.ticket.description ?? ""))
        return { execution: live };
      // Conditional: a QUEUED execution a worker claims meanwhile is building, and finishes.
      if (!(await cancelIn(tx, live, "ticket-edit", "the ticket was edited; a new execution plans from the new text", { in: NOT_STARTED }))) {
        // Polled again and again while the change is built: the ticket is told once per edit.
        const told = await tx.executionEvent.findFirst({
          where: { executionId: live.id, type: "TICKET_EDITED_DURING_CHANGE", payload: { path: ["revisionHash"], equals: input.revisionHash } },
        });
        if (told) return { execution: live, building: true };
        await event(tx, live.id, "TICKET_EDITED_DURING_CHANGE", { revisionHash: input.revisionHash }, live.correlationId);
        const now = await tx.execution.findUniqueOrThrow({ where: { id: live.id }, select: { status: true } });
        return { execution: live, building: true, edited: { planned: before, publishing: now.status === "PUBLISHING" } };
      }
      replaced = { id: live.id, ticket: before };
    }
    const execution = await startRoot(tx, { ...input, idempotencyKey, models: live?.models }, replaced ? { replaces: replaced.id } : {});
    return { execution, ...(replaced ? { replaced } : {}) };
  }).catch(async (error: unknown) => ({ execution: await alreadyCreated(idempotencyKey)(error) }));
};

/** A new root execution of a ticket, sent to the plan step. */
const startRoot = async (
  tx: Prisma.TransactionClient,
  input: { projectId: string; workItemId: string; repositoryId: string; idempotencyKey: string; ticket: { title: string; description: string | null }; taskType: string | null; models: unknown },
  created: Record<string, unknown>,
  models?: RunModels,
) => {
  const place = await placeOf(tx, input);
  const execution = await tx.execution.create({
    data: {
      ...place,
      // Chosen for the run before this one, in its project: another project may have no key for them.
      ...modelsData(place.projectId === input.projectId ? input.models : null, models),
      workItemId: input.workItemId,
      repositoryId: input.repositoryId,
      idempotencyKey: input.idempotencyKey,
      correlationId: crypto.randomUUID(),
      ticketTitle: input.ticket.title,
      ticketDescription: input.ticket.description,
      taskType: input.taskType,
    },
  });
  await event(tx, execution.id, "EXECUTION_CREATED", { workItemId: input.workItemId, ...created }, execution.correlationId);
  await tx.outboxEvent.create({
    data: {
      topic: "execution.plan",
      aggregateId: execution.id,
      payload: {
        executionId: execution.id,
        correlationId: execution.correlationId,
      },
    },
  });
  return execution;
};

/** What a retry can start from: a ticket's newest root execution that failed or was blocked; a canceled one was stopped by a person. */
export const RETRYABLE: ExecutionStatus[] = ["FAILED", "BLOCKED"];

/**
 * Plans a ticket again after its execution failed or was blocked, from the same text: the polls
 * find the failed execution under the ticket's version and start nothing (row 100). Null when it
 * cannot be retried (not a root, not ended that way, or not the ticket's newest), so a second
 * `/retry` starts nothing. It keeps the models chosen for the failed run, with what `models` changes.
 */
export const retryExecution = async (executionId: string, actor: string, models?: RunModels) =>
  prisma.$transaction(async (tx) => {
    const failed = await tx.execution.findUnique({ where: { id: executionId }, include: { workItem: true } });
    if (!failed || failed.parentExecutionId || !RETRYABLE.includes(failed.status)) return null;
    await tx.$queryRaw`SELECT id FROM "WorkItem" WHERE id = ${failed.workItemId} FOR UPDATE`;
    const newest = await tx.execution.findFirst({
      where: { workItemId: failed.workItemId, parentExecutionId: null },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (newest?.id !== failed.id) return null;
    const execution = await startRoot(
      tx,
      { ...failed, idempotencyKey: `${failed.idempotencyKey}:retry`, ticket: ticketOf(failed) },
      { retryOf: failed.id },
      models,
    );
    await event(tx, failed.id, "EXECUTION_RETRIED", { actor, executionId: execution.id }, failed.correlationId);
    return execution;
  });

/**
 * What createExecution did: made `execution`, replacing `replaced` (an edit of a ticket whose
 * change was not being built yet), or found the ticket's live execution `building` a change,
 * which then finishes; nothing new is made for the edit. `edited` is set the first time a version is
 * seen while building: the ticket is told, from the text the change follows (`planned`).
 */
export type CreatedExecution = {
  execution: Prisma.ExecutionGetPayload<object>;
  replaced?: { id: string; ticket: { title: string; description: string | null } };
  building?: boolean;
  edited?: { planned: { title: string; description: string | null }; publishing: boolean };
};

/**
 * An edit of a ticket whose pull request opened (`root`): nothing is planned from it, but the ticket is
 * told once per version (row 96). Returns the text the PR was made from and whether the PR has closed
 * since (merged or not), or null when there is nothing to say: the same text, or already told.
 */
export const recordEditAfterPullRequest = async (rootId: string, revisionHash: string, ticket: { title: string; description: string | null }) =>
  prisma.$transaction(async (tx) => {
    const root = await tx.execution.findUniqueOrThrow({ where: { id: rootId }, include: { workItem: true } });
    // Under the work item's lock, as createExecution: a poll and a sync must not both tell it.
    await tx.$queryRaw`SELECT id FROM "WorkItem" WHERE id = ${root.workItemId} FOR UPDATE`;
    const planned = ticketOf(root);
    if (planned.title === ticket.title && (planned.description ?? "") === (ticket.description ?? "")) return null;
    const told = await tx.executionEvent.findFirst({
      where: { executionId: rootId, type: "TICKET_EDITED_AFTER_PULL_REQUEST", payload: { path: ["revisionHash"], equals: revisionHash } },
    });
    if (told) return null;
    await event(tx, rootId, "TICKET_EDITED_AFTER_PULL_REQUEST", { revisionHash }, root.correlationId);
    // Recorded by the outcome poller when the PR was merged or closed.
    const closed = (await tx.executionEvent.count({ where: { executionId: rootId, type: "PULL_REQUEST_OUTCOME" } })) > 0;
    return { planned, closed };
  });

/**
 * A follow-up round on the pull request `root` opened: a new execution on the
 * same branch, starting from the branch's head, that addresses `feedbackIds`.
 * Its plan is the root's, approved by the request itself, so it goes straight
 * to the run; the person still approves its diff before anything is pushed.
 * Returns undefined when another poll started this round first.
 */
export const createFollowUpExecution = async (
  root: { id: string; projectId: string; workItemId: string; repositoryId: string; branchName: string | null; correlationId: string; ticketTitle: string | null; ticketDescription: string | null; taskType: string | null; models?: unknown },
  feedbackIds: string[],
  headSha: string,
) => {
  if (!root.branchName) throw new Error(`Execution ${root.id} has no published branch`);
  const rootPlan = await prisma.plan.findFirst({
    where: { executionId: root.id, status: "APPROVED" },
    include: { tasks: true },
    orderBy: { version: "desc" },
  });
  const rootTask = rootPlan?.tasks[0];
  if (!rootPlan || !rootTask) throw new Error(`Execution ${root.id} has no approved plan`);
  const round = (await prisma.execution.count({ where: { parentExecutionId: root.id } })) + 1;
  const summary = `Change the open pull request as its feedback asks (follow-up round ${round}); what the ticket requires must still hold.`;
  const snapshotHash = hashSnapshot({ root: root.id, round, feedbackIds, headSha });
  // The round number in the key: two polls starting the same round cannot both succeed.
  const idempotencyKey = `${root.id}:follow-up:${round}`;
  return prisma
    .$transaction(async (tx) => {
      const place = await placeOf(tx, root);
      const execution = await tx.execution.create({
        data: {
          ...place,
          // The root's own models, as on a retry.
          ...modelsData(place.projectId === root.projectId ? root.models : null),
          workItemId: root.workItemId,
          repositoryId: root.repositoryId,
          parentExecutionId: root.id,
          // The root's ticket, which its approved plan was written from: an edit after the PR opened is not read.
          ticketTitle: root.ticketTitle,
          ticketDescription: root.ticketDescription,
          // The root's type, which its approved plan was made for.
          taskType: root.taskType,
          status: "QUEUED",
          baseSha: headSha,
          branchName: root.branchName,
          idempotencyKey,
          correlationId: crypto.randomUUID(),
        },
      });
      const plan = await tx.plan.create({
        data: {
          executionId: execution.id,
          version: 1,
          status: "APPROVED",
          summary,
          acceptanceCriteria: json(rootPlan.acceptanceCriteria),
          estimates: { taskCount: 1 },
          snapshotHash,
        },
      });
      await tx.planTask.create({
        data: {
          planId: plan.id,
          key: rootTask.key,
          title: rootTask.title,
          description: rootTask.description,
          type: rootTask.type,
          // The root's examples and requirements still hold; its questions were settled by its approval.
          expectedOutput: json({ ...(rootTask.expectedOutput as Record<string, unknown>), summary, questions: [] }),
        },
      });
      await tx.approval.create({
        data: { executionId: execution.id, type: "PLAN", snapshotHash, status: "APPROVED", actor: "feedback", decidedAt: new Date() },
      });
      const claimed = await tx.executionFeedback.updateMany({
        where: { id: { in: feedbackIds }, executionId: root.id, addressedByExecutionId: null },
        data: { addressedByExecutionId: execution.id },
      });
      if (claimed.count !== feedbackIds.length) throw new FollowUpTakenError();
      await event(tx, execution.id, "FOLLOW_UP_CREATED", { parentExecutionId: root.id, round, feedbackIds, baseSha: headSha }, execution.correlationId);
      await event(tx, root.id, "FOLLOW_UP_STARTED", { executionId: execution.id, round }, root.correlationId);
      await tx.outboxEvent.create({
        data: {
          topic: "execution.run",
          aggregateId: execution.id,
          payload: { executionId: execution.id, correlationId: execution.correlationId },
        },
      });
      return { execution, round };
    })
    .catch((error: unknown) => {
      if (error instanceof FollowUpTakenError) return undefined;
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return undefined;
      throw error;
    });
};

/** What a round recorded on its feedback, cleared so the next round carries it as new (an old FIXED verdict must not ride along). */
export const RELEASED_FEEDBACK = { addressedByExecutionId: null, verdict: null, verdictNote: null, testCommand: null, repliedAt: null };

/** The feedback was claimed by a round another poll started at the same time. */
class FollowUpTakenError extends Error {}

/**
 * Two syncs of one connection (the tracker poller and POST .../sync) can create the
 * same execution at once; the one that loses returns the winner's instead of a 409
 * (reference eval dayjs-589, DeepSeek x3 node/06-vague-csv-import).
 */
const alreadyCreated = (idempotencyKey: string) => async (error: unknown) => {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    const created = await prisma.execution.findUnique({ where: { idempotencyKey } });
    if (created) return created;
  }
  throw error;
};

export const submitPlan = async (
  executionId: string,
  input: {
    summary: string;
    acceptanceCriteria: unknown[];
    tasks: Array<{
      key: string;
      title: string;
      description: string;
      type?: string;
      dependsOn?: string[];
      /** What the agent wrote for the task (its plan), shown and approved with it. */
      expectedOutput?: unknown;
    }>;
  },
) => {
  const execution = await prisma.execution.findUnique({
    where: { id: executionId },
    include: { plans: { orderBy: { version: "desc" }, take: 1 } },
  });
  if (!execution) throw AppError.notFound("Execution not found");
  // Canceled while the plan was written (an edit of the ticket, row 96): the plan step ends quietly.
  if (execution.status === "CANCELED") throw new ExecutionCanceledError(executionId);
  if (!["INGESTED", "PLANNING"].includes(execution.status))
    throw AppError.conflict(`Cannot plan execution in ${execution.status}`);
  const keys = new Set(input.tasks.map((task) => task.key));
  if (
    keys.size !== input.tasks.length ||
    input.tasks.some((task) =>
      task.dependsOn?.some((dep) => !keys.has(dep) || dep === task.key),
    )
  )
    throw AppError.badRequest("Plan contains invalid task dependencies");
  const snapshotHash = hashSnapshot(input);
  return prisma.$transaction(async (tx) => {
    const plan = await tx.plan.create({
      data: {
        executionId,
        version: (execution.plans[0]?.version ?? 0) + 1,
        status: "PENDING_APPROVAL",
        summary: input.summary,
        acceptanceCriteria: json(input.acceptanceCriteria),
        estimates: { taskCount: input.tasks.length },
        snapshotHash,
      },
    });
    const created = new Map<string, string>();
    for (const task of input.tasks) {
      const row = await tx.planTask.create({
        data: {
          planId: plan.id,
          key: task.key,
          title: task.title,
          description: task.description,
          type: task.type ?? "IMPLEMENT",
          expectedOutput: json(task.expectedOutput ?? {}),
        },
      });
      created.set(task.key, row.id);
    }
    for (const task of input.tasks)
      for (const dependency of task.dependsOn ?? [])
        await tx.planTaskDependency.create({
          data: {
            taskId: created.get(task.key)!,
            dependsOnId: created.get(dependency)!,
          },
        });
    await tx.approval.create({
      data: { executionId, type: "PLAN", snapshotHash },
    });
    // Conditional: a cancel while the plan was being written wins.
    const moved = await tx.execution.updateMany({
      where: { id: executionId, status: { in: ["INGESTED", "PLANNING"] } },
      data: { status: "AWAITING_PLAN_APPROVAL" },
    });
    if (moved.count !== 1) throw new ExecutionCanceledError(executionId);
    await event(
      tx,
      executionId,
      "PLAN_SUBMITTED",
      { planId: plan.id, snapshotHash },
      execution.correlationId,
    );
    return plan;
  });
};

const approvalTransitions: Record<
  ApprovalType,
  { from: ExecutionStatus; to: ExecutionStatus; topic: string }
> = {
  PLAN: {
    from: "AWAITING_PLAN_APPROVAL",
    to: "QUEUED",
    topic: "execution.run",
  },
  PUBLISH: {
    from: "AWAITING_PUBLISH_APPROVAL",
    to: "PUBLISHING",
    topic: "execution.publish",
  },
};

/**
 * A plan approval answered with feedback instead of a decision: the pending
 * plan is superseded and the plan step writes the next version with the
 * feedback. After config.planMaxVersions plans the execution is blocked, so
 * a conversation cannot go on forever.
 */
export const requestPlanRevision = async (
  executionId: string,
  snapshotHash: string,
  actor: string,
  feedback: string,
  models?: RunModels,
) =>
  prisma.$transaction(async (tx) => {
    const execution = await tx.execution.findUnique({ where: { id: executionId } });
    if (!execution) throw AppError.notFound("Execution not found");
    if (execution.status !== "AWAITING_PLAN_APPROVAL")
      throw AppError.conflict("Execution is not awaiting plan approval");
    const approval = await tx.approval.findFirst({
      where: { executionId, type: "PLAN", status: "PENDING" },
      orderBy: { requestedAt: "desc" },
    });
    if (!approval) throw AppError.notFound("Pending approval not found");
    if (approval.snapshotHash !== snapshotHash)
      throw AppError.conflict(
        "Snapshot hash does not match the pending approval; review the latest snapshot",
      );
    const versions = await tx.plan.count({ where: { executionId } });
    const revised = versions < config.planMaxVersions;
    const decidedCount = await tx.approval.updateMany({
      where: { id: approval.id, status: "PENDING" },
      data: { status: "REJECTED", actor, comment: feedback, decidedAt: new Date() },
    });
    const moved = await tx.execution.updateMany({
      where: { id: executionId, status: "AWAITING_PLAN_APPROVAL" },
      data: revised
        ? { status: "PLANNING", ...(models && modelsData(execution.models, models)) }
        : {
            status: "BLOCKED",
            lastError: `The plan was revised ${versions} times without being approved (PLAN_MAX_VERSIONS)`,
            completedAt: new Date(),
          },
    });
    if (decidedCount.count !== 1 || moved.count !== 1)
      throw AppError.conflict("Approval was already decided");
    await tx.plan.updateMany({
      where: { executionId, status: "PENDING_APPROVAL" },
      data: { status: "SUPERSEDED" },
    });
    if (revised)
      await tx.outboxEvent.create({
        data: {
          topic: "execution.plan",
          aggregateId: executionId,
          payload: { executionId, correlationId: execution.correlationId },
        },
      });
    await event(tx, executionId, "PLAN_REVISION_REQUESTED", { actor, feedback, revised }, execution.correlationId);
    return { revised };
  });

export const decideApproval = async (
  executionId: string,
  type: ApprovalType,
  approved: boolean,
  snapshotHash: string,
  actor: string,
  comment?: string,
  models?: RunModels,
) =>
  prisma.$transaction(async (tx) => {
    const execution = await tx.execution.findUnique({
      where: { id: executionId },
    });
    if (!execution) throw AppError.notFound("Execution not found");
    const transition = approvalTransitions[type];
    if (execution.status !== transition.from)
      throw AppError.conflict(
        `Execution is not awaiting ${type.toLowerCase()} approval`,
      );
    const approval = await tx.approval.findFirst({
      where: { executionId, type, status: "PENDING" },
      orderBy: { requestedAt: "desc" },
    });
    if (!approval) throw AppError.notFound("Pending approval not found");
    if (approval.snapshotHash !== snapshotHash)
      throw AppError.conflict(
        "Snapshot hash does not match the pending approval; review the latest snapshot",
      );
    // Conditional updates so concurrent decisions cannot both succeed.
    const decidedCount = await tx.approval.updateMany({
      where: { id: approval.id, status: "PENDING" },
      data: {
        status: approved ? "APPROVED" : "REJECTED",
        actor,
        comment,
        decidedAt: new Date(),
      },
    });
    const moved = await tx.execution.updateMany({
      where: { id: executionId, status: transition.from },
      data: approved
        ? { status: transition.to, ...(models && modelsData(execution.models, models)) }
        : {
            status: "CANCELED",
            lastError: `${type} rejected: ${comment ?? "No reason supplied"}`,
            completedAt: new Date(),
          },
    });
    if (decidedCount.count !== 1 || moved.count !== 1)
      throw AppError.conflict("Approval was already decided");
    const decided = await tx.approval.findUniqueOrThrow({
      where: { id: approval.id },
    });
    if (approved) {
      await tx.outboxEvent.create({
        data: {
          topic: transition.topic,
          aggregateId: executionId,
          payload: { executionId, correlationId: execution.correlationId },
        },
      });
      if (type === "PLAN")
        await tx.plan.updateMany({
          where: { executionId, status: "PENDING_APPROVAL" },
          data: { status: "APPROVED" },
        });
    }
    await event(
      tx,
      executionId,
      approved ? `${type}_APPROVED` : `${type}_REJECTED`,
      { actor, comment },
      execution.correlationId,
    );
    return decided;
  });

/**
 * Approves a plan, with the person's answer to each decision it asks for. Refused while one is open.
 * An answer other than the recommended one sends the plan back to be written for it, and it is approved again.
 */
export const approvePlan = async (
  executionId: string,
  snapshotHash: string,
  actor: string,
  comment?: string,
  answers: DecisionAnswers = [],
  models?: RunModels,
) => {
  const plan = await prisma.plan.findFirst({
    where: { executionId, snapshotHash, status: "PENDING_APPROVAL" },
    include: { tasks: true },
  });
  const { decisions } = readDecisions((plan?.tasks[0]?.expectedOutput as { decisions?: unknown } | null)?.decisions);
  const { open, replan, text } = settleDecisions(decisions, answers);
  if (open.length)
    throw AppError.conflict(`The plan needs an answer before it can be approved: ${open.map(({ question }) => question).join(" ")}`);
  const note = [text, comment].filter(Boolean).join("\n\n") || undefined;
  return replan
    ? requestPlanRevision(executionId, snapshotHash, actor, note ?? "", models)
    : decideApproval(executionId, "PLAN", true, snapshotHash, actor, note, models);
};

/**
 * Rejects a follow-up round's change with feedback, without ending the work
 * on its pull request: the round ends unpublished, the feedback is stored on
 * the root as a request, and everything the round addressed waits again with
 * its answers cleared, so the next poll starts a round with all of it. Before,
 * a rejected round kept a review bot's findings marked handled, so they were
 * never fixed or answered (dynamic-csv PR #38, 2026-11-26). A first change
 * goes back to planning with the feedback instead.
 */
export const requestChangeRevision = async (
  executionId: string,
  snapshotHash: string,
  actor: string,
  feedback: string,
) =>
  prisma.$transaction(async (tx) => {
    const execution = await tx.execution.findUnique({ where: { id: executionId } });
    if (!execution) throw AppError.notFound("Execution not found");
    if (execution.status !== "AWAITING_PUBLISH_APPROVAL")
      throw AppError.conflict("Execution is not awaiting publish approval");
    const approval = await tx.approval.findFirst({
      where: { executionId, type: "PUBLISH", status: "PENDING" },
      orderBy: { requestedAt: "desc" },
    });
    if (!approval) throw AppError.notFound("Pending approval not found");
    if (approval.snapshotHash !== snapshotHash)
      throw AppError.conflict(
        "Snapshot hash does not match the pending approval; review the latest snapshot",
      );
    const decidedCount = await tx.approval.updateMany({
      where: { id: approval.id, status: "PENDING" },
      data: { status: "REJECTED", actor, comment: feedback, decidedAt: new Date() },
    });
    // A first change has no pull request for a round to work on: it goes back to planning with the
    // feedback, as a plan does, and the person approves the new plan before the run (row 79).
    if (!execution.parentExecutionId) {
      const versions = await tx.plan.count({ where: { executionId } });
      const revised = versions < config.planMaxVersions;
      // The new plan reads the ticket as it is now: an edit made while the change was built reaches it, and is approved with it (row 96).
      const current = await tx.workItem.findUniqueOrThrow({ where: { id: execution.workItemId }, select: { title: true, description: true } });
      const moved = await tx.execution.updateMany({
        where: { id: executionId, status: "AWAITING_PUBLISH_APPROVAL" },
        data: revised
          ? { status: "PLANNING", leaseUntil: null, ticketTitle: current.title, ticketDescription: current.description }
          : { status: "BLOCKED", lastError: `The plan was revised ${versions} times without a change being published (PLAN_MAX_VERSIONS)`, completedAt: new Date() },
      });
      if (decidedCount.count !== 1 || moved.count !== 1)
        throw AppError.conflict("Approval was already decided");
      await tx.plan.updateMany({ where: { executionId, status: "APPROVED" }, data: { status: "SUPERSEDED" } });
      if (revised)
        await tx.outboxEvent.create({
          data: { topic: "execution.plan", aggregateId: executionId, payload: { executionId, correlationId: execution.correlationId } },
        });
      await event(tx, executionId, "CHANGE_REVISION_REQUESTED", { actor, feedback, replanned: revised }, execution.correlationId);
      return { revised, replanned: true };
    }
    // CANCELED, as a rejection was before: it pushed nothing, and maxFollowUpRounds does not count it.
    const moved = await tx.execution.updateMany({
      where: { id: executionId, status: "AWAITING_PUBLISH_APPROVAL" },
      data: { status: "CANCELED", lastError: `PUBLISH rejected with feedback for a new round: ${feedback}`, completedAt: new Date() },
    });
    if (decidedCount.count !== 1 || moved.count !== 1)
      throw AppError.conflict("Approval was already decided");
    const released = await tx.executionFeedback.updateMany({
      where: { addressedByExecutionId: executionId },
      data: RELEASED_FEEDBACK,
    });
    await tx.executionFeedback.create({
      data: {
        executionId: execution.parentExecutionId,
        source: "TICKET_REPLY",
        externalId: `publish-rejection:${approval.id}`,
        author: actor.replace(/^[a-z]+:/, ""),
        body: feedback,
        requestsChanges: true,
        writtenAt: new Date(),
      },
    });
    await event(tx, executionId, "CHANGE_REVISION_REQUESTED", { actor, feedback, released: released.count }, execution.correlationId);
    return { revised: true, replanned: false };
  });
