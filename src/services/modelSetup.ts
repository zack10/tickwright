// The models the web setup stores in the agent of the chosen project, else of the one the setup screens work in: a main model, one per step
// of a run where it differs, and a key per provider, encrypted. Nothing else can be changed from the page, and a key is never read back.
import { config } from "../config";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { Step, STEPS } from "../prompts";
import { ChosenModel, chosenWith, eachCallModel, RunModels, stepModels, storedKeys, withStepModels } from "../utils/agentConfig";
import { decrypt, encrypt } from "../utils/crypto";
import { describeError } from "../utils/safeError";
import { ENDED } from "./executionService";
import { LLMService } from "./llm/LLMService";
import { getProviderRegistry } from "./llm/registry";
import { HOLDS, isEmpty, projectMonths, startOfUtcMonth } from "./projectAllowance";
import { costOf, currentPrices, promptName } from "./usageSummary";

const SETUP_PROJECT_NAME = "default";
/** The project the setup pages store into. */
export const setupProject = () => prisma.project.findFirst({ where: { isSetup: true }, include: { agents: true }, orderBy: { createdAt: "asc" } });
export const createSetupProject = () => prisma.project.create({ data: { name: SETUP_PROJECT_NAME, isSetup: true }, include: { agents: true } });

export const llm = new LLMService();

// The agent's default mode calls tools, so a provider without them cannot run it.
const usable = () => getProviderRegistry().list().filter((provider) => config.executionAgentMode !== "tool_loop" || provider.supportsTools);

/** The chosen project; with none chosen, the one the setup pages store into. */
export const projectFor = async (id?: string) => {
  if (!id) return setupProject();
  const project = await prisma.project.findFirst({ where: { id }, include: { agents: true } });
  if (!project) throw AppError.notFound("Project not found");
  return project;
};

const keysOf = (agent: { provider: string | null; config: unknown } | undefined) => (agent ? storedKeys(agent) : {});

export const modelSetting = async () => {
  // Each project keeps its own agent. The newest first: one just made has neither a model nor a repository yet.
  const projects = await prisma.project.findMany({
    include: { ...HOLDS, agents: true, repositories: { select: { id: true, owner: true, name: true, _count: { select: { executions: { where: { status: { notIn: ENDED } } } } } }, orderBy: { name: "asc" } } },
    orderBy: { createdAt: "desc" },
  });
  const { used, limit, resetsAt } = await llm.usageToday();
  const months = await projectMonths(projects);
  return {
    providers: usable().map(({ key, label }) => ({ key, label })),
    projects: projects.map(({ id, name, monthlyTokens, repositories, agents: [agent], _count }) => ({
      id,
      name,
      empty: isEmpty({ _count }),
      repositories: repositories.map((repository) => ({ id: repository.id, busy: repository._count.executions > 0, name: `${repository.owner}/${repository.name}`, ...(months.get(id)?.repositories.get(repository.id) ?? { tokens: 0, runs: 0 }) })),
      provider: agent?.provider ?? null,
      model: agent?.model ?? null,
      steps: stepModels(agent?.config),
      // Only which providers have one.
      keys: Object.keys(keysOf(agent)).sort(),
      monthlyTokens,
      month: { tokens: months.get(id)?.tokens ?? 0, cost: months.get(id)?.cost ?? null, lastTokens: months.get(id)?.lastTokens ?? 0, costPerMillion: months.get(id)?.costPerMillion ?? null },
    })),
    // Set on the server, for all projects together; a run keeps the limit it was created with.
    limits: { run: config.executionMaxTokens, day: limit, usedToday: used, resetsAt, monthResetsAt: startOfUtcMonth(1) },
  };
};

/** The models a key can use; without one, the server's. */
const namesOf = async (provider: string, apiKey?: string) => {
  const known = usable().find((item) => item.key === provider);
  if (!known) throw AppError.badRequest("That provider is not configured on this server, or has no tool calling");
  try {
    return (await llm.listModels(provider, apiKey)).map((model) => model.name).sort();
  } catch (error) {
    console.warn("Listing models for setup failed:", describeError(error));
    throw AppError.badRequest(`${known.label} did not list its models. Check the API key.`);
  }
};

const LAST_RUNS = 20;

/** The tokens each step used in one run, on average over the project's last ended runs; rounds on a pull request are not counted. */
const usualTokens = async (projectId: string) => {
  const rows = await prisma.$queryRaw<Array<{ id: string; purpose: string; inputTokens: number; cachedInputTokens: number; outputTokens: number }>>`
    SELECT r."id", u."purpose", sum(u."inputTokens")::float8 AS "inputTokens", sum(u."cachedInputTokens")::float8 AS "cachedInputTokens", sum(u."outputTokens")::float8 AS "outputTokens"
    FROM (SELECT "id" FROM "Execution" WHERE "projectId" = ${projectId} AND "parentExecutionId" IS NULL AND "status"::text = ANY(${ENDED}) ORDER BY "createdAt" DESC LIMIT ${LAST_RUNS}) r
    JOIN "LlmUsage" u ON u."executionId" = r."id" GROUP BY 1, 2`;
  return (step: Step) => {
    const own = rows.filter((row) => (STEPS[step] as readonly string[]).includes(promptName(row.purpose)));
    // A run that never got to a step says nothing about it.
    const runs = new Set(own.map((row) => row.id)).size;
    const mean = (of: "inputTokens" | "cachedInputTokens" | "outputTokens") => own.reduce((total, row) => total + row[of], 0) / runs;
    return runs ? { inputTokens: mean("inputTokens"), cachedInputTokens: mean("cachedInputTokens"), outputTokens: mean("outputTokens") } : null;
  };
};

/**
 * The models of a provider with the given key, else the project's stored one, else the server's, and the dollars each step of a usual run
 * of the project would cost on them: null for a step none of its runs got to, and no entry for a model without a price.
 */
export const modelsFor = async (provider: string, apiKey?: string, projectId?: string) => {
  const project = await projectFor(projectId);
  const stored = keysOf(project?.agents[0])[provider];
  const models = await namesOf(provider, apiKey || (stored ? decrypt(stored) : undefined));
  const [usual, priceOf] = await Promise.all([project && usualTokens(project.id), currentPrices()]);
  const costs: Record<string, Record<Step, number | null>> = {};
  for (const model of models) {
    const price = priceOf(provider, model);
    const cost = (step: Step) => {
      const tokens = usual?.(step);
      return tokens ? costOf(tokens, price) : null;
    };
    if (price) costs[model] = { plan: cost("plan"), code: cost("code"), review: cost("review") };
  }
  return { models, costs };
};

const same = (a?: ChosenModel | null, b?: ChosenModel | null) => a?.provider === b?.provider && a?.model === b?.model;

/** Refuses a chosen model that its provider, asked with the key a run would use, does not offer. */
const refuseMissing = (providers: Iterable<string>, chosen: Array<ChosenModel | null | undefined>, keyOf: (provider: string) => string | undefined) =>
  Promise.all(
    [...new Set(providers)].map(async (provider) => {
      const names = await namesOf(provider, keyOf(provider));
      const missing = chosen.find((item) => item?.provider === provider && !names.includes(item.model));
      if (missing) throw AppError.badRequest(`The provider does not offer ${missing.model} to this key`);
    }),
  );
const storedOr = (stored: Record<string, string>) => (provider: string) => (stored[provider] ? decrypt(stored[provider]) : undefined);

/** Checks the models a person chooses for one run; one it already had is not asked for again. */
export const checkRunModels = async (executionId: string, models: RunModels) => {
  const execution = await prisma.execution.findUnique({ where: { id: executionId }, select: { models: true, projectId: true, repository: { select: { projectId: true } } } });
  // The decision itself says that it is gone.
  if (!execution) return;
  // A retry runs in the repository's project now, and keeps nothing chosen in another.
  const { projectId } = execution.repository;
  const before = projectId === execution.projectId ? chosenWith(execution.models, undefined) : {};
  const changed = (Object.keys(models) as Step[]).flatMap((step) => (models[step] && !same(models[step], before[step]) ? [models[step]!] : []));
  await refuseMissing(changed.map(({ provider }) => provider), changed, storedOr(keysOf((await projectFor(projectId))?.agents[0])));
};

interface ModelChange extends ChosenModel {
  projectId?: string;
  /** The key of `provider`; the same as naming it in `keys`. */
  apiKey?: string;
  /** New keys, by provider. */
  keys?: Record<string, string>;
  /** A step's own model, null for the main one; a step left out keeps what it has. */
  steps?: Partial<Record<Step, ChosenModel | null>>;
}

export const saveModel = async ({ provider, model, apiKey, keys, steps = {}, projectId }: ModelChange) => {
  const agent = (await projectFor(projectId))?.agents[0];
  const entered = { ...keys, ...(apiKey && { [provider]: apiKey }) };
  const stored = keysOf(agent);
  const before = stepModels(agent?.config);
  const main = { provider, model };
  const chosen: Array<{ now: ChosenModel | null; was: ChosenModel | null }> = (Object.keys(STEPS) as Step[]).map((step) => ({ now: { ...before, ...steps }[step] ?? null, was: before[step] }));
  chosen.push({ now: main, was: agent?.provider && agent.model ? { provider: agent.provider, model: agent.model } : null });
  // Only what changed is asked for: another provider that does not answer now must not block the change.
  const asked = [...Object.keys(entered), ...chosen.flatMap(({ now, was }) => (now && !same(now, was) ? [now.provider] : []))];
  await refuseMissing(asked, chosen.map(({ now }) => now), (key) => entered[key] ?? storedOr(stored)(key));
  const project = (await projectFor(projectId)) ?? (await createSetupProject());
  // A key belongs to its provider: the main model's stands apart, and none is sent to another provider.
  const { [provider]: own, ...others } = { ...stored, ...Object.fromEntries(Object.entries(entered).map(([key, value]) => [key, encrypt(value)])) };
  const next = withStepModels(agent?.config, steps);
  delete next.apiKey;
  delete next.keys;
  // A new key also replaces one the API stored with a single call's model.
  eachCallModel(next, ({ apiKey: old, ...entry }) => (old === undefined || entered[String(entry.provider)] ? entry : { ...entry, apiKey: old }));
  const data = { provider, model, config: { ...next, ...(own && { apiKey: own }), ...(Object.keys(others).length && { keys: others }) } as object };
  if (agent) await prisma.agent.update({ where: { id: agent.id }, data });
  else await prisma.agent.create({ data: { ...data, name: "Tickwright", projectId: project.id } });
  return modelSetting();
};
