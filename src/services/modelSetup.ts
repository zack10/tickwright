// The model the web setup stores: the agent of the chosen project, else of the one the setup screens work in, with its key encrypted.
// Only these three fields can be changed from the page, and a key is never read back.
import { config } from "../config";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { decrypt, encrypt } from "../utils/crypto";
import { describeError } from "../utils/safeError";
import { LLMService } from "./llm/LLMService";
import { getProviderRegistry } from "./llm/registry";
import { startOfUtcDay } from "./llm/usageLedger";

export const SETUP_PROJECT = "default";

export const llm = new LLMService();

type Config = Record<string, unknown>;

// The agent's default mode calls tools, so a provider without them cannot run it.
const usable = () => getProviderRegistry().list().filter((provider) => config.executionAgentMode !== "tool_loop" || provider.supportsTools);

const projectFor = async (id?: string) => {
  const project = await prisma.project.findFirst({ where: id ? { id } : { name: SETUP_PROJECT }, include: { agents: true }, orderBy: { createdAt: "asc" } });
  if (id && !project) throw AppError.notFound("Project not found");
  return project;
};

const storedKey = (agent: { config: unknown } | undefined) => (agent?.config as Config | null)?.apiKey as string | undefined;

/** Tokens each project's runs used today (UTC): the usage rows name the run, and the run its project. */
const tokensToday = async () => {
  const rows = await prisma.llmUsage.groupBy({ by: ["executionId"], where: { createdAt: { gte: startOfUtcDay() }, executionId: { not: null } }, _sum: { inputTokens: true, outputTokens: true } });
  const runs = await prisma.execution.findMany({ where: { id: { in: rows.map((row) => row.executionId!) } }, select: { id: true, projectId: true } });
  const projectOf = new Map(runs.map((run) => [run.id, run.projectId]));
  const totals = new Map<string, number>();
  for (const { executionId, _sum } of rows) {
    const project = projectOf.get(executionId!);
    if (project) totals.set(project, (totals.get(project) ?? 0) + (_sum.inputTokens ?? 0) + (_sum.outputTokens ?? 0));
  }
  return totals;
};

export const modelSetting = async () => {
  // Each project keeps its own agent. One with neither a model nor a repository has nothing to run.
  const projects = await prisma.project.findMany({
    where: { OR: [{ name: SETUP_PROJECT }, { agents: { some: {} } }, { repositories: { some: {} } }] },
    include: { agents: true, repositories: { select: { name: true }, orderBy: { name: "asc" } } },
    orderBy: { createdAt: "asc" },
  });
  const { used, limit, resetsAt } = await llm.usageToday();
  const tokens = await tokensToday();
  return {
    providers: usable().map(({ key, label }) => ({ key, label })),
    projects: projects.map(({ id, name, repositories, agents: [agent] }) => ({
      id,
      name,
      repositories: repositories.map((repository) => repository.name),
      provider: agent?.provider ?? null,
      model: agent?.model ?? null,
      hasKey: Boolean(storedKey(agent)),
      tokensToday: tokens.get(id) ?? 0,
    })),
    // Set on the server, for all projects together; a run keeps the limit it was created with.
    limits: { run: config.executionMaxTokens, day: limit, usedToday: used, resetsAt },
  };
};

/** The models a key can use: the given key, else the stored one of the same provider, else the server's. */
export const modelsFor = async (provider: string, apiKey?: string, projectId?: string) => {
  if (!usable().some((item) => item.key === provider)) throw AppError.badRequest("That provider is not configured on this server, or has no tool calling");
  const agent = (await projectFor(projectId))?.agents[0];
  const stored = agent?.provider === provider ? storedKey(agent) : undefined;
  try {
    const models = await llm.listModels(provider, apiKey || (stored ? decrypt(stored) : undefined));
    return models.map((model) => model.name).sort();
  } catch (error) {
    console.warn("Listing models for setup failed:", describeError(error));
    throw AppError.badRequest("The provider did not list its models. Check the API key.");
  }
};

export const saveModel = async ({ provider, model, apiKey, projectId }: { provider: string; model: string; apiKey?: string; projectId?: string }) => {
  if (!(await modelsFor(provider, apiKey, projectId)).includes(model)) throw AppError.badRequest("The provider does not offer that model to this key");
  const project = (await projectFor(projectId)) ?? (await prisma.project.create({ data: { name: SETUP_PROJECT }, include: { agents: true } }));
  const agent = project.agents[0];
  const next: Config = { ...((agent?.config as Config | null) ?? {}) };
  if (apiKey) next.apiKey = encrypt(apiKey);
  // A key belongs to its provider: it must not be sent to another one.
  else if (agent?.provider !== provider) delete next.apiKey;
  const data = { provider, model, config: next as object };
  if (agent) await prisma.agent.update({ where: { id: agent.id }, data });
  else await prisma.agent.create({ data: { ...data, name: "Tickwright", projectId: project.id } });
  return modelSetting();
};
