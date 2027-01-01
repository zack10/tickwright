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

/**
 * The tracker of a repository's tickets with its connection's decrypted config, or undefined when its project has none enabled.
 * Found by the repository and not by a run's project: a repository that moved took its ticket source with it.
 */
export const trackerFor = async (repositoryId: string, system: ExternalSystem) => {
  const adapter = getTrackerAdapterForSystem(system);
  if (!adapter) return;
  const connections = await prisma.integrationConnection.findMany({
    where: { type: adapter.type, enabled: true, project: { repositories: { some: { id: repositoryId } } } },
  });
  const configs = connections.map((connection) => openIntegrationConfig(connection.encryptedConfig));
  // Its own before another repository's of the project, whose token may not reach this ticket.
  const config = configs.find((item) => item.repositoryId === repositoryId) ?? configs[0];
  return config && { adapter, config };
};
