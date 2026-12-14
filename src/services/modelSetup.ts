// The model the web setup stores: the agent of the project the setup screens work in, with its key encrypted.
// Only these three fields can be changed from the page, and a key is never read back.
import { config } from "../config";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { decrypt, encrypt } from "../utils/crypto";
import { describeError } from "../utils/safeError";
import { LLMService } from "./llm/LLMService";
import { getProviderRegistry } from "./llm/registry";

export const SETUP_PROJECT = "default";

export const llm = new LLMService();

type Config = Record<string, unknown>;

// The agent's default mode calls tools, so a provider without them cannot run it.
const usable = () => getProviderRegistry().list().filter((provider) => config.executionAgentMode !== "tool_loop" || provider.supportsTools);

const setupProject = () => prisma.project.findFirst({ where: { name: SETUP_PROJECT }, include: { agents: true }, orderBy: { createdAt: "asc" } });

const storedKey = (agent: { config: unknown } | undefined) => (agent?.config as Config | null)?.apiKey as string | undefined;

export const modelSetting = async () => {
  const project = await setupProject();
  const agent = project?.agents[0];
  return {
    providers: usable().map(({ key, label }) => ({ key, label })),
    provider: agent?.provider ?? null,
    model: agent?.model ?? null,
    hasKey: Boolean(storedKey(agent)),
    // Each project keeps its own agent; the screen says so when there are others.
    otherProjects: await prisma.project.count({ where: { agents: { some: {} }, NOT: { id: project?.id ?? "" } } }),
  };
};

/** The models a key can use: the given key, else the stored one of the same provider, else the server's. */
export const modelsFor = async (provider: string, apiKey?: string) => {
  if (!usable().some((item) => item.key === provider)) throw AppError.badRequest("That provider is not configured on this server, or has no tool calling");
  const agent = (await setupProject())?.agents[0];
  const stored = agent?.provider === provider ? storedKey(agent) : undefined;
  try {
    const models = await llm.listModels(provider, apiKey || (stored ? decrypt(stored) : undefined));
    return models.map((model) => model.name).sort();
  } catch (error) {
    console.warn("Listing models for setup failed:", describeError(error));
    throw AppError.badRequest("The provider did not list its models. Check the API key.");
  }
};

export const saveModel = async ({ provider, model, apiKey }: { provider: string; model: string; apiKey?: string }) => {
  if (!(await modelsFor(provider, apiKey)).includes(model)) throw AppError.badRequest("The provider does not offer that model to this key");
  const project = (await setupProject()) ?? (await prisma.project.create({ data: { name: SETUP_PROJECT }, include: { agents: true } }));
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
