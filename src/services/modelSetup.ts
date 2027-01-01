// The model the web setup stores: the agent of the chosen project, else of the one the setup screens work in, with its key encrypted.
// Only these three fields can be changed from the page, and a key is never read back.
import { config } from "../config";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { decrypt, encrypt } from "../utils/crypto";
import { describeError } from "../utils/safeError";
import { ENDED } from "./executionService";
import { LLMService } from "./llm/LLMService";
import { getProviderRegistry } from "./llm/registry";
import { HOLDS, isEmpty, projectMonths, startOfUtcMonth } from "./projectAllowance";

const SETUP_PROJECT_NAME = "default";
/** The project the setup pages store into. */
export const setupProject = () => prisma.project.findFirst({ where: { isSetup: true }, include: { agents: true }, orderBy: { createdAt: "asc" } });
export const createSetupProject = () => prisma.project.create({ data: { name: SETUP_PROJECT_NAME, isSetup: true }, include: { agents: true } });

export const llm = new LLMService();

type Config = Record<string, unknown>;

// The agent's default mode calls tools, so a provider without them cannot run it.
const usable = () => getProviderRegistry().list().filter((provider) => config.executionAgentMode !== "tool_loop" || provider.supportsTools);

/** The chosen project; with none chosen, the one the setup pages store into. */
export const projectFor = async (id?: string) => {
  if (!id) return setupProject();
  const project = await prisma.project.findFirst({ where: { id }, include: { agents: true } });
  if (!project) throw AppError.notFound("Project not found");
  return project;
};

const storedKey = (agent: { config: unknown } | undefined) => (agent?.config as Config | null)?.apiKey as string | undefined;

export const modelSetting = async () => {
  // Each project keeps its own agent. The newest first: one just made has neither a model nor a repository yet.
  const projects = await prisma.project.findMany({
    include: { ...HOLDS, agents: true, repositories: { select: { id: true, owner: true, name: true, _count: { select: { executions: { where: { status: { notIn: ENDED } } } } } }, orderBy: { name: "asc" } } },
    orderBy: { createdAt: "desc" },
  });
  const { used, limit, resetsAt } = await llm.usageToday();
  const months = await projectMonths(projects.map(({ id, agents: [agent] }) => ({ id, provider: agent?.provider, model: agent?.model })));
  return {
    providers: usable().map(({ key, label }) => ({ key, label })),
    projects: projects.map(({ id, name, monthlyTokens, repositories, agents: [agent], _count }) => ({
      id,
      name,
      empty: isEmpty({ _count }),
      repositories: repositories.map((repository) => ({ id: repository.id, busy: repository._count.executions > 0, name: `${repository.owner}/${repository.name}`, ...(months.get(id)?.repositories.get(repository.id) ?? { tokens: 0, runs: 0 }) })),
      provider: agent?.provider ?? null,
      model: agent?.model ?? null,
      hasKey: Boolean(storedKey(agent)),
      monthlyTokens,
      month: { tokens: months.get(id)?.tokens ?? 0, cost: months.get(id)?.cost ?? null, lastTokens: months.get(id)?.lastTokens ?? 0, costPerMillion: months.get(id)?.costPerMillion ?? null },
    })),
    // Set on the server, for all projects together; a run keeps the limit it was created with.
    limits: { run: config.executionMaxTokens, day: limit, usedToday: used, resetsAt, monthResetsAt: startOfUtcMonth(1) },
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
  const project = (await projectFor(projectId)) ?? (await createSetupProject());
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
