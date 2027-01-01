import { Prisma } from "@prisma/client";
import { ExecutionPromptName, Step, STEPS } from "../prompts";
import { encrypt } from "./crypto";

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Applies `change` to config.reviewer and every config.models entry (each can carry its own key). */
export const eachCallModel = (config: JsonRecord, change: (entry: JsonRecord) => JsonRecord) => {
  if (isRecord(config.reviewer)) config.reviewer = change(config.reviewer);
  if (isRecord(config.models))
    config.models = Object.fromEntries(
      Object.entries(config.models).map(([name, entry]) => [name, isRecord(entry) ? change(entry) : entry]),
    );
};

const KINDS = Object.keys(STEPS) as Step[];
const keyOf = (value: unknown) => (isRecord(value) && typeof value.apiKey === "string" ? value.apiKey : undefined);

export type ChosenModel = { provider: string; model: string };
type StoredAgent = { provider: string | null; config: unknown };

/** The model the config names for one kind of call; undefined: the agent's own. As a run resolves it (planning.ts, agentCalls.ts). */
export const callModelOf = (config: unknown, name: string): ChosenModel | undefined => {
  if (!isRecord(config)) return undefined;
  const models = isRecord(config.models) ? config.models : {};
  const entry = models[name] ?? (name === "planner" ? models.plan : (STEPS.review as readonly string[]).includes(name) ? config.reviewer : undefined);
  return isRecord(entry) ? { provider: String(entry.provider), model: String(entry.model) } : undefined;
};

/** The model chosen for each step of a run; null: the agent's own. */
export const stepModels = (config: unknown) =>
  Object.fromEntries(KINDS.map((step) => [step, callModelOf(config, STEPS[step][0]) ?? callModelOf(config, STEPS[step][1]) ?? null])) as Record<Step, ChosenModel | null>;

/** Every provider's stored key, still encrypted: the agent's own, `config.keys`, and one that came with a call's model. */
export const storedKeys = ({ provider, config }: StoredAgent): Record<string, string> => {
  if (!isRecord(config)) return {};
  const entries = [...(isRecord(config.models) ? Object.values(config.models) : []), config.reviewer].filter(isRecord);
  return {
    ...Object.fromEntries(entries.flatMap((entry) => (keyOf(entry) ? [[String(entry.provider), keyOf(entry)!]] : []))),
    ...(isRecord(config.keys) ? (config.keys as Record<string, string>) : {}),
    ...(provider && keyOf(config) ? { [provider]: keyOf(config)! } : {}),
  };
};

/** The config with a model per step; a step left out keeps what it has, also calls of it that were set one by one through the API. */
export const withStepModels = (config: unknown, steps: Partial<Record<Step, ChosenModel | null>>): JsonRecord => {
  const next: JsonRecord = isRecord(config) ? { ...config } : {};
  const now = stepModels(config);
  for (const step of KINDS) {
    const chosen = steps[step];
    if (chosen === undefined || (chosen?.provider === now[step]?.provider && chosen?.model === now[step]?.model)) continue;
    const names: readonly ExecutionPromptName[] = STEPS[step];
    const others = Object.entries(isRecord(next.models) ? next.models : {}).filter(([name]) => !names.includes(name as ExecutionPromptName));
    next.models = Object.fromEntries([...others, ...(chosen ? names.map((name) => [name, { provider: chosen.provider, model: chosen.model }]) : [])]);
    if (step === "review") delete next.reviewer;
  }
  return next;
};

/** The models chosen for one run, by step; null or missing: the project's. */
export type RunModels = Partial<Record<Step, ChosenModel | null>>;

/** The run's choice with what a person just decided: null goes back to the project's model. */
export const chosenWith = (stored: unknown, change: RunModels | undefined) =>
  Object.fromEntries(Object.entries({ ...(isRecord(stored) ? stored : {}), ...change }).filter(([, chosen]) => chosen)) as RunModels;

/** The project's agent as one run uses it: the run's own models, each on the key the project has for its provider. */
export const agentForRun = <T extends StoredAgent>(agent: T, models: unknown): T => {
  const chosen = chosenWith(models, undefined);
  if (!Object.keys(chosen).length) return agent;
  // Before a step's entries are replaced: one of them may be all that holds its provider's key.
  return { ...agent, config: { ...withStepModels(agent.config, chosen), keys: storedKeys(agent) } };
};

export const protectAgentConfig = (
  value: unknown,
): Prisma.InputJsonObject | undefined => {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const config = { ...(value as JsonRecord) };
  if (typeof config.apiKey === "string" && config.apiKey.length > 0) {
    config.apiKey = encrypt(config.apiKey);
  }
  if (isRecord(config.keys))
    config.keys = Object.fromEntries(Object.entries(config.keys).map(([provider, key]) => [provider, typeof key === "string" && key ? encrypt(key) : key]));
  eachCallModel(config, (entry) =>
    typeof entry.apiKey === "string" && entry.apiKey.length > 0 ? { ...entry, apiKey: encrypt(entry.apiKey) } : entry,
  );
  return config as Prisma.InputJsonObject;
};

/**
 * The config an update stores, from what the client sent (already through protectAgentConfig).
 * The API never returns keys, so a client that saves the config it read would erase them: a key
 * the update does not mention is kept, and `apiKey: null` removes it. A key stays only with the
 * provider it belongs to (`providerChanged` for the agent's own, the entry's provider for a call model).
 */
export const keepStoredKeys = (stored: unknown, update: Prisma.InputJsonObject | undefined, providerChanged = false) => {
  if (!update) return update;
  const before = isRecord(stored) ? stored : {};
  const keep = (next: JsonRecord, old: unknown, sameProvider: boolean): JsonRecord => {
    if (next.apiKey === null) {
      const rest = { ...next };
      delete rest.apiKey;
      return rest;
    }
    if (next.apiKey !== undefined || !sameProvider || !isRecord(old) || typeof old.apiKey !== "string") return next;
    return { ...next, apiKey: old.apiKey };
  };
  const config = keep({ ...(update as JsonRecord) }, before, !providerChanged);
  const oldModels = isRecord(before.models) ? before.models : {};
  const sameAs = (old: unknown, next: JsonRecord) => isRecord(old) && old.provider === next.provider;
  if (isRecord(config.reviewer)) config.reviewer = keep(config.reviewer, before.reviewer, sameAs(before.reviewer, config.reviewer));
  if (isRecord(config.models))
    config.models = Object.fromEntries(
      Object.entries(config.models).map(([name, entry]) => [name, isRecord(entry) ? keep(entry, oldModels[name], sameAs(oldModels[name], entry)) : entry]),
    );
  const keys = Object.entries({ ...(isRecord(before.keys) ? before.keys : {}), ...(isRecord(config.keys) ? config.keys : {}) }).filter(([, key]) => key !== null);
  if (keys.length) config.keys = Object.fromEntries(keys);
  else delete config.keys;
  return config as Prisma.InputJsonObject;
};

export const redactAgent = <T extends { config?: unknown }>(
  agent: T,
): Omit<T, "config"> & { config?: JsonRecord } => {
  const { config, ...safe } = agent;
  if (!config || typeof config !== "object" || Array.isArray(config))
    return safe;
  const publicConfig = { ...(config as JsonRecord) };
  delete publicConfig.apiKey;
  delete publicConfig.keys;
  eachCallModel(publicConfig, ({ apiKey: _apiKey, ...entry }) => entry);
  return { ...safe, config: publicConfig };
};
