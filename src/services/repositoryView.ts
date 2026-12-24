// The Repositories screen: every repository of every project, its ticket sources and what waits for a person.
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { sourceControlFor } from "../integrations/sourceControl";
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
      reviewers: repository.reviewers,
      reviewBots: repository.reviewBots,
      sources: sources.flatMap((source) => (source && source.repositoryId === repository.id ? [{ name: source.name, details: source.details, error: source.error, checkedAt: source.checkedAt }] : [])),
      environment: proposal && {
        hash: proposal.hash,
        image: proposal.toolchain.image,
        setup: proposal.toolchain.setup ?? [],
        checks: proposal.toolchain.checks,
        env: proposal.toolchain.env ?? {},
        dependencyFiles: proposal.toolchain.dependencyFiles ?? [],
        rationale: proposal.rationale,
        runId: proposal.executionId,
      },
    };
  });
};

const activeRepository = async (id: string) => {
  const repository = await prisma.repository.findFirst({ where: { id, active: true } });
  if (!repository) throw AppError.notFound("No such repository");
  return repository;
};

/** Who can be listed as a reviewer, from the code host; undefined when it will not say, so the page asks for typed names. */
export const repositoryPeople = async ({ repositoryId }: { repositoryId: string }) => {
  const repository = await activeRepository(repositoryId);
  try {
    const logins = await (await sourceControlFor(repository)).collaborators();
    return { people: logins?.length ? logins.map((login) => ({ value: login, label: login })) : undefined };
  } catch (error) {
    console.warn(`Collaborators of ${repository.owner}/${repository.name}: ${describeError(error)}`);
    return { people: undefined };
  }
};

// Logins match ignoring case (feedbackIntake.ts), so "Sam" and "sam" are one person.
const logins = (names: string[]) => {
  const kept = new Map<string, string>();
  for (const name of names.map((item) => item.trim().replace(/^@/, "")).filter(Boolean)) if (!kept.has(name.toLowerCase())) kept.set(name.toLowerCase(), name);
  return [...kept.values()];
};

/** Whose pull request reviews and comments, and which bots' findings, are read (feedbackIntake.ts). */
export const saveReviewers = async ({ repositoryId, reviewers, reviewBots }: { repositoryId: string; reviewers: string[]; reviewBots: string[] }) => {
  await activeRepository(repositoryId);
  await prisma.repository.update({ where: { id: repositoryId }, data: { reviewers: logins(reviewers), reviewBots: logins(reviewBots) } });
  return repositoryViews();
};
