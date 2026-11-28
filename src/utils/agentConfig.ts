import { Prisma } from "@prisma/client";
import { encrypt } from "./crypto";

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Applies `change` to config.reviewer and every config.models entry (each can carry its own key). */
const eachCallModel = (config: JsonRecord, change: (entry: JsonRecord) => JsonRecord) => {
  if (isRecord(config.reviewer)) config.reviewer = change(config.reviewer);
  if (isRecord(config.models))
    config.models = Object.fromEntries(
      Object.entries(config.models).map(([name, entry]) => [name, isRecord(entry) ? change(entry) : entry]),
    );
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
  eachCallModel(publicConfig, ({ apiKey: _apiKey, ...entry }) => entry);
  return { ...safe, config: publicConfig };
};
