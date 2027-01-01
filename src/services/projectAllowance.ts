// A project's tokens by month (UTC): what its runs used, what that cost, and the monthly allowance that holds new work once it is used up.
// Work already going is never stopped by it: only the outbox's messages that start planning or coding wait.
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { callModelOf, ChosenModel } from "../utils/agentConfig";
import { costOf, currentPrices, PriceOf, promptName } from "./usageSummary";

/** The first moment of this month, or of the month `offset` months away. */
export const startOfUtcMonth = (offset = 0, now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));

/** Tokens of one project's calls of one kind to one model for one repository on one day. */
export interface MonthRow {
  projectId: string;
  repositoryId: string;
  purpose: string;
  provider: string;
  model: string;
  at: Date;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

const tokensOf = (row: MonthRow) => row.inputTokens + row.outputTokens;
const sum = (rows: MonthRow[], of: (row: MonthRow) => number) => rows.reduce((total, row) => total + of(row), 0);

/** What a project used since `month` began, and before it (the month before is all that is read); `modelOf` is the model a kind of call runs on now. */
export const monthOf = (rows: MonthRow[], month: Date, modelOf: (purpose: string) => ChosenModel | undefined, priceOf: PriceOf) => {
  const current = rows.filter((row) => row.at >= month);
  const costs = current.map((row) => costOf(row, priceOf(row.provider, row.model, row.at)));
  const again = rows.map((row) => {
    const now = modelOf(row.purpose);
    return costOf(row, now && priceOf(now.provider, now.model));
  });
  const all = sum(rows, tokensOf);
  return {
    tokens: sum(current, tokensOf),
    // Each model at its own price. Unknown rather than too low when one of them has none.
    cost: costs.some((cost) => cost === null) ? null : costs.reduce<number>((total, cost) => total + (cost ?? 0), 0),
    lastTokens: all - sum(current, tokensOf),
    // What a million tokens would cost on the project's models now, with this project's own share of each step, cached input and output.
    costPerMillion: all && !again.includes(null) ? (again.reduce<number>((total, cost) => total + (cost ?? 0), 0) / all) * 1_000_000 : null,
  };
};

/** This month's and last month's use of each project, by the project its runs were created in. */
export const projectMonths = async (projects: Array<{ id: string; agents: Array<{ provider: string | null; model: string | null; config: unknown }> }>) => {
  const month = startOfUtcMonth();
  const ids = projects.map((project) => project.id);
  const [rows, runs, priceOf] = await Promise.all([
    prisma.$queryRaw<MonthRow[]>`
      SELECT e."projectId", e."repositoryId", u."purpose", u."provider", u."model", max(u."createdAt") AS "at",
        sum(u."inputTokens")::float8 AS "inputTokens", sum(u."cachedInputTokens")::float8 AS "cachedInputTokens", sum(u."outputTokens")::float8 AS "outputTokens"
      FROM "LlmUsage" u JOIN "Execution" e ON e."id" = u."executionId"
      WHERE u."createdAt" >= ${startOfUtcMonth(-1)} AND e."projectId" = ANY(${ids})
      GROUP BY 1, 2, 3, 4, 5, date_trunc('day', u."createdAt")`,
    // A follow-up round belongs to its first change, as on the Cost page.
    prisma.$queryRaw<Array<{ projectId: string; repositoryId: string; runs: number }>>`
      SELECT e."projectId", e."repositoryId", count(DISTINCT coalesce(e."parentExecutionId", e."id"))::int AS "runs"
      FROM "LlmUsage" u JOIN "Execution" e ON e."id" = u."executionId"
      WHERE u."createdAt" >= ${month} AND e."projectId" = ANY(${ids})
      GROUP BY 1, 2`,
    currentPrices(),
  ]);
  return new Map(
    projects.map((project) => {
      const own = rows.filter((row) => row.projectId === project.id);
      const repositories = new Map(
        runs.filter((row) => row.projectId === project.id).map(({ repositoryId, runs: count }) => [repositoryId, { tokens: sum(own.filter((row) => row.repositoryId === repositoryId && row.at >= month), tokensOf), runs: count }]),
      );
      const [agent] = project.agents;
      const main = agent?.provider && agent.model ? { provider: agent.provider, model: agent.model } : undefined;
      return [project.id, { ...monthOf(own, month, (purpose) => callModelOf(agent?.config, promptName(purpose)) ?? main, priceOf), repositories }];
    }),
  );
};

/** On an outbox row that waits for its project's allowance; the page reads it to say why a run has not started. */
export const HELD_FOR_ALLOWANCE = "Waiting for the project's monthly token allowance";

const STARTS_WORK = ["execution.plan", "execution.run"];

/** The messages that would start planning or coding in a project that has used up its month's tokens. */
export const heldForAllowance = async (rows: Array<{ id: string; topic: string; aggregateId: string; payload: unknown }>) => {
  // A run taken up again after its worker stopped had started before: it finishes.
  const starting = rows.filter((row) => STARTS_WORK.includes(row.topic) && !(row.payload as { resumed?: boolean } | null)?.resumed);
  if (!starting.length) return new Set<string>();
  const executions = await prisma.execution.findMany({
    where: { id: { in: starting.map((row) => row.aggregateId) }, project: { monthlyTokens: { not: null } } },
    select: { id: true, projectId: true, project: { select: { monthlyTokens: true } } },
  });
  const allowed = new Map(executions.map((execution) => [execution.projectId, execution.project.monthlyTokens!]));
  if (!allowed.size) return new Set<string>();
  const used = await prisma.$queryRaw<Array<{ projectId: string; tokens: number }>>`
    SELECT e."projectId", sum(u."inputTokens" + u."outputTokens")::float8 AS "tokens"
    FROM "LlmUsage" u JOIN "Execution" e ON e."id" = u."executionId"
    WHERE u."createdAt" >= ${startOfUtcMonth()} AND e."projectId" = ANY(${[...allowed.keys()]})
    GROUP BY 1`;
  const usedUp = new Set(used.filter((row) => row.tokens >= allowed.get(row.projectId)!).map((row) => row.projectId));
  const waiting = new Set(executions.filter((execution) => usedUp.has(execution.projectId)).map((execution) => execution.id));
  return new Set(starting.filter((row) => waiting.has(row.aggregateId)).map((row) => row.id));
};

/** Adds to each run whether its next step waits for the allowance. */
export const withHeld = async <T extends { id: string }>(runs: T[]) => {
  const rows = await prisma.outboxEvent.findMany({ where: { status: "PENDING", lastError: HELD_FOR_ALLOWANCE, aggregateId: { in: runs.map((run) => run.id) } }, select: { aggregateId: true } });
  const held = new Set(rows.map((row) => row.aggregateId));
  return runs.map((run) => ({ ...run, waitsForAllowance: held.has(run.id) }));
};

const nameTaken = async (name: string, except?: string) =>
  Boolean(await prisma.project.findFirst({ where: { id: { not: except }, name: { equals: name, mode: "insensitive" } }, select: { id: true } }));

/** Renames a project or changes its monthly allowance (null: each run has its own limit); what is left out stays. */
export const saveProject = async ({ projectId, name, monthlyTokens }: { projectId: string; name?: string; monthlyTokens?: number | null }) => {
  if (!(await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } }))) throw AppError.notFound("Project not found");
  if (name !== undefined && (await nameTaken(name, projectId))) throw AppError.conflict("Another project has this name");
  await prisma.project.update({ where: { id: projectId }, data: { name, monthlyTokens } });
};

/** A project with a name only: its model and its repositories are chosen next. */
export const addProject = async (name: string) => {
  if (await nameTaken(name)) throw AppError.conflict("Another project has this name");
  await prisma.project.create({ data: { name } });
};

/** What a project can hold besides its model. */
export const HOLDS = { _count: { select: { repositories: true, integrations: true, workItems: true, executions: true, tasks: true } } };
/** Nothing is lost with it: also no past runs, whose tokens and cost the Cost page still shows. */
export const isEmpty = (project: { _count: Record<string, number> }) => Object.values(project._count).every((count) => count === 0);

/** Deletes an empty project with its model and key. */
export const removeProject = (projectId: string) =>
  prisma.$transaction(async (tx) => {
    // Deleting a project deletes its repositories: one being connected now must be seen first, or wait and fail.
    await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${projectId} FOR UPDATE`;
    const project = await tx.project.findUnique({ where: { id: projectId }, include: HOLDS });
    if (!project) throw AppError.notFound("Project not found");
    if (!isEmpty(project)) throw AppError.conflict("Only a project with no repositories and no past runs can be deleted");
    await tx.agent.deleteMany({ where: { projectId } });
    await tx.project.delete({ where: { id: projectId } });
  });
