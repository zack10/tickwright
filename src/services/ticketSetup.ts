// The setup page's tickets step. Saving only reads the tracker: the poller picks the connection up, never this.
import { IntegrationType } from "@prisma/client";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { getTrackerAdapter, trackerIntegrationTypes } from "../integrations/trackerRegistry";
import { IssueTrackerAdapter, SetupValues } from "../integrations/types";
import { describeError } from "../utils/safeError";
import { openIntegrationConfig, sealIntegrationConfig } from "./integrationConfigService";

interface Answers {
  source: IntegrationType;
  repositoryId: string;
  values: SetupValues;
}

const adapterFor = (source: IntegrationType) => {
  const adapter = getTrackerAdapter(source);
  if (!adapter) throw AppError.badRequest(`${source} is not a ticket source`);
  return adapter;
};

/** The chosen repository as an adapter reads it, with its own project: that project's agent works on its tickets. */
const chosen = async (repositoryId: string) => {
  const repository = await prisma.repository.findFirst({ where: { id: repositoryId, active: true }, include: { project: { include: { agents: { select: { id: true } } } } } });
  if (!repository) throw AppError.badRequest("Connect that repository first");
  const connection = repository.connectionId ? await prisma.integrationConnection.findUnique({ where: { id: repository.connectionId } }) : null;
  const installationId = connection ? (openIntegrationConfig(connection.encryptedConfig).installationId as string | undefined) : repository.githubInstallationId;
  return {
    project: repository.project,
    repository: { id: repository.id, owner: repository.owner, name: repository.name, provider: repository.provider as IntegrationType, installationId },
  };
};

export const ticketSetup = async () => {
  const [found, connections] = await Promise.all([
    prisma.repository.findMany({ where: { active: true }, include: { project: { include: { agents: { select: { id: true } } } } }, orderBy: [{ owner: "asc" }, { name: "asc" }], take: 200 }),
    prisma.integrationConnection.findMany({ where: { enabled: true, type: { in: trackerIntegrationTypes() } } }),
  ]);
  const repositories = found.map((item) => ({ id: item.id, name: `${item.owner}/${item.name}`, hasModel: item.project.agents.length > 0 }));
  const connected = await Promise.all(
    connections.map(async (connection) => {
      const adapter = adapterFor(connection.type);
      // One connection that cannot be read must not hide the others.
      try {
        const config = openIntegrationConfig(connection.encryptedConfig);
        const approvers = Array.isArray(config.approvers) ? config.approvers.join(", ") : "";
        return {
          id: connection.id,
          source: adapter.setup.name,
          repositoryId: String(config.repositoryId),
          // Only what is not secret.
          details: [
            ...(await adapter.setup.describe(config)),
            { label: "Can approve on the ticket", value: approvers || "No one (approve on this page)" },
          ],
          error: connection.lastError,
        };
      } catch (error) {
        console.warn(`Connection ${connection.id} could not be read: ${describeError(error)}`);
        return { id: connection.id, source: adapter.setup.name, repositoryId: "", details: [], error: "Its settings could not be read" };
      }
    }),
  );
  return { repositories, sources: trackerIntegrationTypes().map((type) => ({ type, name: adapterFor(type).setup.name })), connected };
};

export const ticketFields = async ({ source, repositoryId, values }: Answers) => {
  return adapterFor(source).setup.fields(values, (await chosen(repositoryId)).repository);
};

/** Another enabled connection picking up the same tickets, in any project. */
const takenBy = async (adapter: IssueTrackerAdapter, source: string, own: { projectId: string; name: string }) => {
  const others = await prisma.integrationConnection.findMany({ where: { enabled: true, type: adapter.type } });
  return others.some(
    (other) => !(other.projectId === own.projectId && other.name === own.name) && adapter.setup.source(openIntegrationConfig(other.encryptedConfig)) === source,
  );
};

/**
 * Leaves the given connection the only enabled one picking up its tickets for its repository: older ones are
 * disabled, not deleted. The API replaces rather than refuses, so a caller re-creating with a new token keeps working
 * (the e2e setup did this and left four pairs that read every card twice).
 */
export const retireDuplicates = async (connection: { id: string; type: IntegrationType; enabled: boolean; encryptedConfig: unknown }) => {
  const adapter = getTrackerAdapter(connection.type);
  if (!adapter || !connection.enabled) return 0;
  const own = openIntegrationConfig(connection.encryptedConfig);
  const others = await prisma.integrationConnection.findMany({ where: { enabled: true, type: connection.type, id: { not: connection.id } } });
  const same = others.filter((other) => {
    try {
      const config = openIntegrationConfig(other.encryptedConfig);
      return config.repositoryId === own.repositoryId && adapter.setup.source(config) === adapter.setup.source(own);
    } catch {
      return false; // An unreadable connection picks up nothing.
    }
  });
  if (same.length) await prisma.integrationConnection.updateMany({ where: { id: { in: same.map((other) => other.id) } }, data: { enabled: false } });
  return same.length;
};

/** The connection these answers make, proven readable, and how many tickets it matches now. Nothing is stored. */
const prepare = async ({ source, repositoryId, values, approvers }: Answers & { approvers: string }) => {
  const adapter = adapterFor(source);
  const { project, repository } = await chosen(repositoryId);
  // Each project runs its own agent: without one, every ticket picked up here would fail.
  if (!project.agents.length) throw AppError.badRequest("Add a model first: tickets picked up now would have no model to work with");
  const config = {
    ...adapter.setup.config(values, repository),
    approvers: approvers.split(",").map((name) => name.trim()).filter(Boolean),
  };
  if (!adapter.configSchema.safeParse(config).success) throw AppError.badRequest("Fill in every field first");
  const picks = adapter.setup.source(config);
  const own = { projectId: project.id, name: picks };
  if (await takenBy(adapter, picks, own)) throw AppError.conflict("Those tickets are already picked up by another connection");
  let waiting: number;
  try {
    waiting = (await adapter.fetchEligibleItems(config)).items.length;
  } catch (error) {
    console.warn(`${adapter.setup.name} setup: ${describeError(error)}`);
    throw error instanceof AppError ? error : AppError.badRequest(`${adapter.setup.name} could not be read with these settings`);
  }
  return { adapter, config, own, waiting };
};

export const checkTickets = async (answers: Answers & { approvers: string }) => ({ waiting: (await prepare(answers)).waiting });

/** `confirmed` is the count the person was shown: what picks tickets up is saved only for that many. */
export const saveTickets = async ({ confirmed, ...answers }: Answers & { approvers: string; confirmed: string }) => {
  const { adapter, config, own, waiting } = await prepare(answers);
  if (String(waiting) !== confirmed) throw AppError.conflict(`${waiting} tickets carry the label now, not ${confirmed}: check again`);
  const encryptedConfig = sealIntegrationConfig(config);
  await prisma.integrationConnection.upsert({
    where: { projectId_type_name: { ...own, type: adapter.type } },
    create: { ...own, type: adapter.type, encryptedConfig },
    update: { encryptedConfig, enabled: true, lastError: null },
  });
  return { ...(await ticketSetup()), waiting };
};

/** Stops a source: disabled, not deleted. */
export const removeTickets = async ({ id }: { id: string }) => {
  const { count } = await prisma.integrationConnection.updateMany({ where: { id, type: { in: trackerIntegrationTypes() } }, data: { enabled: false } });
  if (!count) throw AppError.notFound("No such ticket source");
  return ticketSetup();
};
