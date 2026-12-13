import { ExternalSystem, IntegrationType } from "@prisma/client";
import prisma from "../db";
import { openIntegrationConfig } from "../services/integrationConfigService";
import { githubIssuesAdapter } from "./githubIssuesAdapter";
import { trelloAdapter } from "./trelloAdapter";
import { IssueTrackerAdapter } from "./types";

const byType = new Map<IntegrationType, IssueTrackerAdapter>();
const bySystem = new Map<ExternalSystem, IssueTrackerAdapter>();

export const registerTrackerAdapter = (adapter: IssueTrackerAdapter) => {
  byType.set(adapter.type, adapter);
  bySystem.set(adapter.externalSystem, adapter);
};

registerTrackerAdapter(trelloAdapter);
registerTrackerAdapter(githubIssuesAdapter);
// Register other tracker adapters here.

/** Adapter for an IntegrationConnection type, or undefined if it isn't a tracker (e.g. GITHUB). */
export const getTrackerAdapter = (type: IntegrationType) => byType.get(type);

/** Adapter that owns work items from an external system. */
export const getTrackerAdapterForSystem = (system: ExternalSystem) =>
  bySystem.get(system);

export const trackerIntegrationTypes = (): IntegrationType[] => [
  ...byType.keys(),
];

/** The tracker of a work item with its connection's decrypted config, or undefined when the project has none enabled. */
export const trackerFor = async (projectId: string, system: ExternalSystem) => {
  const adapter = getTrackerAdapterForSystem(system);
  if (!adapter) return;
  const connection = await prisma.integrationConnection.findFirst({
    where: { projectId, type: adapter.type, enabled: true },
  });
  return connection ? { adapter, config: openIntegrationConfig(connection.encryptedConfig) } : undefined;
};
