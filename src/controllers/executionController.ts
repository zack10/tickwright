import { IntegrationType, Prisma } from "@prisma/client";
import { Request, Response } from "express";
import { config } from "../config";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { asyncHandler } from "../middleware/asyncHandler";
import { parseVerificationConfig } from "../services/toolchain";
import { StoredProposal } from "../services/toolchain/discovery";
import {
  cancelExecution,
  createExecution,
  approvePlan,
  decideApproval,
  requestChangeRevision,
  requestPlanRevision,
  retryExecution,
  submitPlan,
} from "../services/executionService";
import { getSourceControlAdapter } from "../integrations/sourceControl";
import { getTrackerAdapter, trackerFor } from "../integrations/trackerRegistry";
import { taskTypeOf } from "../services/taskTypes";
import { syncIntegrationConnection } from "../services/ingestionService";
import { TicketGroup, ticketPage } from "../services/paging";
import { addProject, removeProject, saveProject, withHeld } from "../services/projectAllowance";
import { latestDiffOf, toolCallsOf, withOutcomes } from "../services/runView";
import { sealSetupSecrets, sealTestSecrets } from "../services/setupSecrets";
import { setupStatus } from "../services/setupStatus";
import { currentPrices, modelsOfRun } from "../services/usageSummary";
import { checkRunModels, modelSetting, modelsFor, saveModel } from "../services/modelSetup";
import { connectRepository, githubSetup, saveGithubApp } from "../services/githubSetup";
import { moveRepository } from "../services/repositoryMove";
import { repositoryPeople, repositoryViews, saveReviewers, saveRunLimits } from "../services/repositoryView";
import { checkTickets, editTickets, removeTickets, retireDuplicates, saveTickets, ticketFields, ticketSetup } from "../services/ticketSetup";
import {
  openIntegrationConfig,
  redactIntegration,
  sealIntegrationConfig,
} from "../services/integrationConfigService";

export const createRepository = asyncHandler(
  async (req: Request, res: Response) => {
    const {
      projectId,
      owner,
      name,
      defaultBranch,
      provider,
      connectionId,
      githubInstallationId,
      reviewers,
      reviewBots,
      verificationConfig,
      executionPolicy,
    } = req.body;
    if (!getSourceControlAdapter(provider))
      throw AppError.badRequest(`No source-control adapter for provider ${provider}`);
    if (connectionId) {
      const connection = await prisma.integrationConnection.findUnique({ where: { id: connectionId } });
      if (!connection || connection.projectId !== projectId || connection.type !== provider)
        throw AppError.badRequest(`connectionId must be a ${provider} connection of this project`);
    }
    const repository = await prisma.repository.create({
      data: {
        projectId,
        owner,
        name,
        defaultBranch,
        provider,
        connectionId,
        githubInstallationId,
        reviewers,
        reviewBots,
        verificationConfig,
        executionPolicy,
      },
    });
    res.status(201).json(repository);
  },
);
/** Sets a repository's environment, policy, setup or test secrets; later executions use them. */
export const updateRepository = asyncHandler(
  async (req: Request, res: Response) => {
    const { verificationConfig, executionPolicy, reviewers, reviewBots, setupSecrets, testSecrets, environmentProposal } = req.body;
    const repository = await prisma.repository.update({
      where: { id: req.params.id },
      data: {
        verificationConfig,
        executionPolicy,
        reviewers,
        reviewBots,
        // null discards a proposed environment, so the next run discovers one again.
        ...(environmentProposal === null ? { environmentProposal: Prisma.DbNull } : {}),
        ...(setupSecrets !== undefined ? { encryptedSetupSecrets: sealSetupSecrets(setupSecrets) } : {}),
        ...(testSecrets !== undefined ? { encryptedTestSecrets: sealTestSecrets(testSecrets) } : {}),
      },
    });
    // Names only, so a person can see what is set; values never leave.
    res.json({
      ...repository,
      ...(setupSecrets !== undefined ? { setupSecretNames: Object.keys(setupSecrets ?? {}) } : {}),
      ...(testSecrets !== undefined ? { testSecretNames: Object.keys(testSecrets ?? {}) } : {}),
    });
  },
);
/**
 * Approves the environment discovery proposed and a run proved: it becomes
 * the repository's configured environment, so later runs use its checks as
 * fixed checks. The hash must match, so what is approved is what was proved.
 */
export const approveEnvironment = asyncHandler(
  async (req: Request, res: Response) => {
    const repository = await prisma.repository.findUnique({ where: { id: req.params.id } });
    if (!repository) throw AppError.notFound("Repository not found");
    const proposal = repository.environmentProposal as unknown as StoredProposal | null;
    if (!proposal) throw AppError.conflict("This repository has no proposed environment to approve");
    if (proposal.hash !== req.body.proposalHash)
      throw AppError.conflict("The proposed environment has changed; review the current proposal and approve its hash");

    const current = parseVerificationConfig(repository.verificationConfig);
    const verificationConfig = parseVerificationConfig({
      ...current,
      // Proposed variables add to configured ones, as they did when the proposal was proved.
      toolchain: {
        ...current.toolchain,
        ...proposal.toolchain,
        ...(proposal.toolchain.env ? { env: { ...current.toolchain?.env, ...proposal.toolchain.env } } : {}),
      },
    });
    // Only if nothing changed the repository since it was read.
    const { count } = await prisma.repository.updateMany({
      where: { id: repository.id, updatedAt: repository.updatedAt },
      data: {
        verificationConfig: verificationConfig as Prisma.InputJsonObject,
        environmentProposal: Prisma.DbNull,
      },
    });
    if (!count) throw AppError.conflict("The repository changed while approving; try again");
    res.json(await prisma.repository.findUniqueOrThrow({ where: { id: repository.id } }));
  },
);
export const getSetupStatus = asyncHandler(async (_req: Request, res: Response) => {
  res.json(await setupStatus());
});

export const getSetupModel = asyncHandler(async (_req: Request, res: Response) => {
  res.json(await modelSetting());
});

export const listSetupModels = asyncHandler(async (req: Request, res: Response) => {
  res.json(await modelsFor(req.body.provider, req.body.apiKey, req.body.projectId));
});

export const saveSetupModel = asyncHandler(async (req: Request, res: Response) => {
  res.json(await saveModel(req.body));
});

export const saveSetupProject = asyncHandler(async (req: Request, res: Response) => {
  await saveProject(req.body);
  res.json(await modelSetting());
});

export const addSetupProject = asyncHandler(async (req: Request, res: Response) => {
  await addProject(req.body.name);
  res.json(await modelSetting());
});

export const removeSetupProject = asyncHandler(async (req: Request, res: Response) => {
  await removeProject(req.body.projectId);
  res.json(await modelSetting());
});

export const moveSetupRepository = asyncHandler(async (req: Request, res: Response) => {
  await moveRepository(req.body);
  res.json(await modelSetting());
});

export const getSetupGithub = asyncHandler(async (_req: Request, res: Response) => {
  res.json(await githubSetup());
});

export const saveSetupGithubApp = asyncHandler(async (req: Request, res: Response) => {
  res.json(await saveGithubApp(req.body));
});

export const connectSetupRepository = asyncHandler(async (req: Request, res: Response) => {
  res.json(await connectRepository(req.body));
});

export const getSetupTickets = asyncHandler(async (_req: Request, res: Response) => {
  res.json(await ticketSetup());
});

export const listSetupTicketFields = asyncHandler(async (req: Request, res: Response) => {
  res.json(await ticketFields(req.body));
});

export const saveSetupTickets = asyncHandler(async (req: Request, res: Response) => {
  res.json(await saveTickets(req.body));
});

export const checkSetupTickets = asyncHandler(async (req: Request, res: Response) => {
  res.json(await checkTickets(req.body));
});

export const removeSetupTickets = asyncHandler(async (req: Request, res: Response) => {
  res.json(await removeTickets(req.body));
});

export const editSetupTickets = asyncHandler(async (req: Request, res: Response) => {
  res.json(await editTickets(req.body));
});

export const getSetupRepositories = asyncHandler(async (_req: Request, res: Response) => {
  res.json(await repositoryViews());
});

export const listSetupRepositoryPeople = asyncHandler(async (req: Request, res: Response) => {
  res.json(await repositoryPeople(req.body));
});

export const saveSetupReviewers = asyncHandler(async (req: Request, res: Response) => {
  res.json(await saveReviewers(req.body));
});

export const saveSetupLimits = asyncHandler(async (req: Request, res: Response) => {
  res.json(await saveRunLimits(req.body));
});

export const listRepositories = asyncHandler(
  async (req: Request, res: Response) => {
    res.json(
      await prisma.repository.findMany({
        where: { projectId: req.query.projectId as string | undefined },
        take: 100,
      }),
    );
  },
);
// Each tracker or code host knows the shape of its own config; a bad one fails here, not at the next poll.
const checkIntegrationConfig = (type: IntegrationType, secretConfig: Record<string, unknown>) => {
  const checked = (getTrackerAdapter(type) ?? getSourceControlAdapter(type))?.configSchema.safeParse(secretConfig);
  if (checked && !checked.success)
    throw AppError.badRequest(`Invalid ${type} connection config: ${checked.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
};

/** Changes settings of a connection: the given config keys replace the stored ones, and the whole config is checked again. */
export const updateIntegration = asyncHandler(
  async (req: Request, res: Response) => {
    const connection = await prisma.integrationConnection.findUnique({ where: { id: req.params.id } });
    if (!connection) throw AppError.notFound("Integration not found");
    const { config: changes, enabled } = req.body;
    let encryptedConfig: { ciphertext: string } | undefined;
    if (changes) {
      const merged = { ...openIntegrationConfig(connection.encryptedConfig), ...changes };
      checkIntegrationConfig(connection.type, merged);
      encryptedConfig = sealIntegrationConfig(merged);
    }
    const updated = await prisma.integrationConnection.update({
      where: { id: connection.id },
      data: { ...(encryptedConfig ? { encryptedConfig } : {}), ...(enabled !== undefined ? { enabled } : {}) },
    });
    await retireDuplicates(updated);
    res.json(redactIntegration(updated));
  },
);

export const createIntegration = asyncHandler(
  async (req: Request, res: Response) => {
    const { config: secretConfig, projectId, type, name } = req.body;
    checkIntegrationConfig(type, secretConfig);
    const connection = await prisma.integrationConnection.create({
      data: {
        projectId,
        type,
        name,
        encryptedConfig: sealIntegrationConfig(secretConfig),
      },
    });
    await retireDuplicates(connection);
    res.status(201).json(redactIntegration(connection));
  },
);
export const listIntegrations = asyncHandler(
  async (req: Request, res: Response) => {
    const rows = await prisma.integrationConnection.findMany({
      where: { projectId: req.query.projectId as string | undefined },
      take: 100,
    });
    res.json(rows.map(redactIntegration));
  },
);
export const syncIntegration = asyncHandler(
  async (req: Request, res: Response) => {
    res.json(await syncIntegrationConnection(req.params.id));
  },
);
export const listWorkItems = asyncHandler(
  async (req: Request, res: Response) => {
    res.json(
      await prisma.workItem.findMany({
        where: { projectId: req.query.projectId as string | undefined },
        orderBy: { updatedAt: "desc" },
        take: 100,
      }),
    );
  },
);
export const getWorkItem = asyncHandler(async (req: Request, res: Response) => {
  res.json(
    await prisma.workItem.findUniqueOrThrow({
      where: { id: req.params.id },
      include: { executions: true },
    }),
  );
});
export const startExecution = asyncHandler(
  async (req: Request, res: Response) => {
    const workItem = await prisma.workItem.findUniqueOrThrow({
      where: { id: req.body.workItemId },
    });
    const { execution, building } = await createExecution({
      projectId: req.body.projectId,
      repositoryId: req.body.repositoryId,
      workItemId: workItem.id,
      revisionHash: workItem.revisionHash ?? workItem.updatedAt.toISOString(),
      ticket: { title: workItem.title, description: workItem.description },
      // The same labels-to-type setting a poll would use.
      taskType: taskTypeOf(workItem.labels, (await trackerFor(req.body.repositoryId, workItem.externalSystem))?.config.taskTypes),
    });
    // One live execution per ticket (row 96): its change is being built, so no second one starts.
    if (building) throw AppError.conflict(`Execution ${execution.id} of this work item is already making a change`);
    res.status(202).json(execution);
  },
);
// The count is every run the ticket ever had, so a list cut off by its limit cannot understate it.
const named = { repository: { select: { owner: true, name: true } }, workItem: { select: { title: true, _count: { select: { executions: true } } } } };
export const listExecutions = asyncHandler(
  async (req: Request, res: Response) => {
    const where = {
      projectId: req.query.projectId as string | undefined,
      repositoryId: req.query.repositoryId as string | undefined,
      workItemId: req.query.workItemId as string | undefined,
    };
    const [newest, waiting] = await Promise.all([
      // One repository's history goes further back: a busy neighbour pushed it out of the newest 100 (eval runs, 2026-12-08).
      prisma.execution.findMany({ where, orderBy: { createdAt: "desc" }, take: where.repositoryId || where.workItemId ? 500 : 100, include: named }),
      // A run waiting for a person must not drop off the list because newer ones pushed it past the limit.
      prisma.execution.findMany({
        where: { ...where, status: { in: ["AWAITING_PLAN_APPROVAL", "AWAITING_PUBLISH_APPROVAL"] } },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: named,
      }),
    ]);
    const listed = new Set(newest.map((execution) => execution.id));
    res.json(await withHeld(await withOutcomes([...newest, ...waiting.filter((execution) => !listed.has(execution.id))])));
  },
);
// The runs list, one page of tickets at a time, each with all its runs; `counts` are for the filter buttons.
export const listTickets = asyncHandler(async (req: Request, res: Response) => {
  const where = { repositoryId: req.query.repositoryId as string | undefined };
  // shortcut: every run's id and status are read for each page; group and cut in SQL when that takes over ~100 ms.
  const narrow = await prisma.execution.findMany({ where, select: { workItemId: true, status: true, createdAt: true } });
  const { workItemIds, ...view } = ticketPage(narrow, {
    group: req.query.group as TicketGroup | undefined,
    page: Number(req.query.page ?? 1),
    size: Number(req.query.size ?? 10),
  });
  const runs = await prisma.execution.findMany({ where: { ...where, workItemId: { in: workItemIds } }, orderBy: { createdAt: "desc" }, include: named });
  res.json({ ...view, runs: await withHeld(await withOutcomes(runs)) });
});
export const getToolCalls = asyncHandler(async (req: Request, res: Response) => {
  res.json(await toolCallsOf(req.params.id));
});
export const getDiff = asyncHandler(async (req: Request, res: Response) => {
  res.json(await latestDiffOf(req.params.id));
});
export const getExecution = asyncHandler(
  async (req: Request, res: Response) => {
    const [execution, usage, byStep, priceOf] = await Promise.all([
      prisma.execution.findUniqueOrThrow({
        where: { id: req.params.id },
        include: {
          ...named,
          plans: {
            include: {
              tasks: { include: { dependencies: true, attempts: true } },
            },
          },
          approvals: true,
          artifacts: true,
          events: { orderBy: { sequence: "asc" } },
          feedback: { orderBy: { writtenAt: "asc" } },
        },
      }),
      // Every model call the execution made, per model, so its cost can be worked out.
      prisma.llmUsage.groupBy({
        by: ["provider", "model"],
        where: { executionId: req.params.id },
        _count: { _all: true },
        _sum: { inputTokens: true, cachedInputTokens: true, outputTokens: true, reasoningTokens: true },
      }),
      prisma.llmUsage.groupBy({
        by: ["provider", "model", "purpose"],
        where: { executionId: req.params.id },
        _sum: { inputTokens: true, cachedInputTokens: true, outputTokens: true },
      }),
      currentPrices(),
    ]);
    const [[read], agent] = await Promise.all([withOutcomes([execution]).then(withHeld), prisma.agent.findFirst({ where: { projectId: execution.projectId } })]);
    const spent = byStep.map(({ _sum, ...row }) => ({ ...row, inputTokens: _sum.inputTokens ?? 0, cachedInputTokens: _sum.cachedInputTokens ?? 0, outputTokens: _sum.outputTokens ?? 0 }));
    res.json({
      ...read,
      // Which model did each step, and the one it would use now.
      steps: modelsOfRun(execution, agent ?? undefined, spent, priceOf),
      usage: usage.map((row) => ({
        provider: row.provider,
        model: row.model,
        calls: row._count._all,
        inputTokens: row._sum.inputTokens ?? 0,
        cachedInputTokens: row._sum.cachedInputTokens ?? 0,
        outputTokens: row._sum.outputTokens ?? 0,
        reasoningTokens: row._sum.reasoningTokens ?? 0,
      })),
    });
  },
);
export const createPlan = asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json(await submitPlan(req.params.id, req.body));
});
/** Approve, reject, or answer with feedback (`revise`) so the agent revises the plan, or makes a follow-up round's change again. */
export const cancel = asyncHandler(async (req: Request, res: Response) => {
  res.json(await cancelExecution(req.params.id, config.apiAuthActor, req.body?.reason));
});

export const retry = asyncHandler(async (req: Request, res: Response) => {
  if (req.body?.models) await checkRunModels(req.params.id, req.body.models);
  const execution = await retryExecution(req.params.id, config.apiAuthActor, req.body?.models);
  if (!execution) throw AppError.conflict("Only a ticket's newest execution that failed or was blocked can be retried");
  res.status(202).json(execution);
});

export const approve = asyncHandler(async (req: Request, res: Response) => {
  const { models } = req.body;
  if (models && req.params.type !== "plan") throw AppError.badRequest("Models are chosen with a plan, not with a finished change");
  if (models) await checkRunModels(req.params.id, models);
  if (req.body.revise) {
    // A change revised: a round's is made again by a new round, a first change goes back to planning.
    const revise = req.params.type === "plan" ? requestPlanRevision : requestChangeRevision;
    res.json(await revise(req.params.id, req.body.snapshotHash, config.apiAuthActor, req.body.comment, models));
    return;
  }
  if (req.params.type === "plan" && req.body.approved) {
    res.json(await approvePlan(req.params.id, req.body.snapshotHash, config.apiAuthActor, req.body.comment, req.body.answers, models));
    return;
  }
  res.json(
    await decideApproval(
      req.params.id,
      req.params.type.toUpperCase() as "PLAN" | "PUBLISH",
      req.body.approved,
      req.body.snapshotHash,
      config.apiAuthActor,
      req.body.comment,
    ),
  );
});
