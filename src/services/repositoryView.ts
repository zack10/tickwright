// The Repositories screen: every repository of every project, its ticket sources and what waits for a person.
import prisma from "../db";
import { getTrackerAdapter, trackerIntegrationTypes } from "../integrations/trackerRegistry";
import { describeError } from "../utils/safeError";
import { openIntegrationConfig } from "./integrationConfigService";
import type { StoredProposal } from "./toolchain/discovery";

export const repositoryViews = async () => {
  const [repositories, connections] = await Promise.all([
    prisma.repository.findMany({ where: { active: true }, include: { project: { select: { name: true } } }, orderBy: [{ owner: "asc" }, { name: "asc" }], take: 200 }),
    prisma.integrationConnection.findMany({ where: { enabled: true, type: { in: trackerIntegrationTypes() } } }),
  ]);
  const sources = await Promise.all(
    connections.map(async (connection) => {
      const adapter = getTrackerAdapter(connection.type)!;
      const found = { name: adapter.setup.name, error: connection.lastError, checkedAt: connection.lastSyncedAt };
      // One connection that cannot be read must not hide the whole list.
      try {
        const config = openIntegrationConfig(connection.encryptedConfig);
        return { ...found, repositoryId: config.repositoryId, details: await adapter.setup.describe(config) };
      } catch (error) {
        console.warn(`Connection ${connection.id} could not be read: ${describeError(error)}`);
        return null;
      }
    }),
  );
  return repositories.map((repository) => {
    const proposal = repository.environmentProposal as unknown as StoredProposal | null;
    return {
      id: repository.id,
      name: `${repository.owner}/${repository.name}`,
      project: repository.project.name,
      sources: sources.flatMap((source) => (source && source.repositoryId === repository.id ? [{ name: source.name, details: source.details, error: source.error, checkedAt: source.checkedAt }] : [])),
      environment: proposal && {
        hash: proposal.hash,
        image: proposal.toolchain.image,
        setup: proposal.toolchain.setup ?? [],
        checks: proposal.toolchain.checks,
        env: proposal.toolchain.env ?? {},
        rationale: proposal.rationale,
        runId: proposal.executionId,
      },
    };
  });
};
