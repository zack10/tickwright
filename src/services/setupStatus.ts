// What a new install still lacks, as yes or no only: the web page's Get started screen reads it.
import prisma from "../db";
import { appCredentials } from "../integrations/githubApp";
import { trackerIntegrationTypes } from "../integrations/trackerRegistry";

export const setupStatus = async () => {
  const [app, agents, repositories, trackers] = await Promise.all([
    appCredentials(),
    prisma.agent.count({ where: { projectId: { not: null } } }),
    prisma.repository.count(),
    prisma.integrationConnection.count({ where: { enabled: true, type: { in: trackerIntegrationTypes() } } }),
  ]);
  return { model: agents > 0, github: app !== null && repositories > 0, tickets: trackers > 0 };
};
