// What a new install still lacks, as yes or no only: the web page's Get started screen reads it.
import { config } from "../config";
import prisma from "../db";
import { trackerIntegrationTypes } from "../integrations/trackerRegistry";

export const setupStatus = async () => {
  const [agents, repositories, trackers] = await Promise.all([
    prisma.agent.count({ where: { projectId: { not: null } } }),
    prisma.repository.count(),
    prisma.integrationConnection.count({ where: { enabled: true, type: { in: trackerIntegrationTypes() } } }),
  ]);
  return { model: agents > 0, github: Boolean(config.githubAppId && config.githubAppPrivateKey) && repositories > 0, tickets: trackers > 0 };
};
