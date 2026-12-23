// The setup page's tickets step. Saving only reads the tracker: the poller picks the connection up, never this.
import { IntegrationType } from "@prisma/client";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { getTrackerAdapter, trackerIntegrationTypes } from "../integrations/trackerRegistry";
import { IssueTrackerAdapter, SetupValues } from "../integrations/types";
import { describeError } from "../utils/safeError";
import { openIntegrationConfig, sealIntegrationConfig } from "./integrationConfigService";
import { OUTCOME_EVENT } from "./pullRequestOutcomes";
import { outcomeOf, RunInfo } from "./usageSummary";
import { parseTaskTypeLabels, repeatedLabel, TASK_TYPES, TaskType, taskTypeLabelsSchema, typedLabels } from "./taskTypes";

interface Answers {
  source: IntegrationType;
  repositoryId: string;
  values: SetupValues;
  /** The saved source being changed, if any. */
  replaces?: string;
}

/** What the page sends besides the tracker's answers: who approves on the ticket, and each task type's labels, comma-separated. */
type Settings = { approvers: string; taskTypes?: Partial<Record<TaskType, string>> };

const describeTaskTypes = (config: Record<string, unknown>) =>
  Object.entries(typedLabels(config.taskTypes))
    .map(([type, labels]) => `${labels.split(",").join(", ")}: ${type}`)
    .join("; ");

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

/**
 * How many tickets each tracker brought to each repository, and where each ticket's newest run stands, by the Cost tab's rule.
 * shortcut: a run does not record its connection, so two sources of one tracker and repository share their numbers; store it on the execution if they must be told apart.
 */
const ticketCounts = async (repositoryIds: string[]) => {
  const newest = await prisma.execution.findMany({
    where: { parentExecutionId: null, repositoryId: { in: repositoryIds } },
    distinct: ["workItemId", "repositoryId"],
    orderBy: { createdAt: "desc" },
    select: { repositoryId: true, status: true, workItem: { select: { externalSystem: true } }, events: { where: { type: OUTCOME_EVENT }, select: { payload: true }, take: 1 }, artifacts: { where: { type: "PULL_REQUEST" }, select: { id: true }, take: 1 } },
  });
  return (externalSystem: string, repositoryId: string) => {
    const outcomes = newest
      .filter((run) => run.repositoryId === repositoryId && run.workItem.externalSystem === externalSystem)
      // An outcome is recorded only once the pull request is merged or closed: until then it is open.
      .map((run) => outcomeOf({ status: run.status, outcome: (run.events[0]?.payload as RunInfo["outcome"] | undefined) ?? (run.artifacts.length ? { state: "OPEN", mergedAsWritten: null } : null) }));
    const count = (...of: string[]) => outcomes.filter((outcome) => of.includes(outcome)).length;
    return { tickets: outcomes.length, merged: count("merged_as_written", "merged_changed"), open: count("pr_open"), inProgress: count("in_progress"), notMerged: count("no_merged_change") };
  };
};

export const ticketSetup = async () => {
  const [found, connections] = await Promise.all([
    prisma.repository.findMany({ where: { active: true }, include: { project: { include: { agents: { select: { id: true } } } } }, orderBy: [{ owner: "asc" }, { name: "asc" }], take: 200 }),
    prisma.integrationConnection.findMany({ where: { enabled: true, type: { in: trackerIntegrationTypes() } } }),
  ]);
  const repositories = found.map((item) => ({ id: item.id, name: `${item.owner}/${item.name}`, hasModel: item.project.agents.length > 0 }));
  const countsOf = await ticketCounts(repositories.map((item) => item.id));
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
            { label: "Task types from labels", value: describeTaskTypes(config) || "None" },
          ],
          counts: countsOf(adapter.externalSystem, String(config.repositoryId)),
          error: connection.lastError,
        };
      } catch (error) {
        console.warn(`Connection ${connection.id} could not be read: ${describeError(error)}`);
        return { id: connection.id, source: adapter.setup.name, repositoryId: "", details: [], error: "Its settings could not be read" };
      }
    }),
  );
  return { repositories, sources: trackerIntegrationTypes().map((type) => ({ type, name: adapterFor(type).setup.name })), taskTypes: TASK_TYPES, connected };
};

/** The saved source a change replaces: same tracker and repository, still picking tickets up. */
const replaced = async (id: string | undefined, source: IntegrationType, repositoryId: string) => {
  if (!id) return undefined;
  const connection = await prisma.integrationConnection.findFirst({ where: { id, type: source, enabled: true } });
  const config = connection ? openIntegrationConfig(connection.encryptedConfig) : undefined;
  if (!connection || config?.repositoryId !== repositoryId) throw AppError.notFound("No such ticket source");
  return { id: connection.id, config: config as Record<string, unknown> };
};

const isAnswer = (value: unknown): value is string | string[] => typeof value === "string" || (Array.isArray(value) && value.every((item) => typeof item === "string"));

/**
 * The answers, with each secret the page left empty taken from the saved source: a secret is never sent to the page.
 * Only secrets: the page clears a changed board's label and lists on purpose.
 * All or none: a typed secret replaces the saved ones together (a new Trello key does not work with the old key's token).
 */
const withSaved = (adapter: IssueTrackerAdapter, values: SetupValues, saved?: Record<string, unknown>) => {
  const answers: SetupValues = { ...values };
  const secrets = adapter.setup.secrets ?? [];
  if (secrets.some((key) => answers[key]?.length)) return answers;
  for (const key of secrets) if (isAnswer(saved?.[key])) answers[key] = saved[key] as string;
  return answers;
};

/** A form without the links that carry a saved secret (Trello's token link holds the key): the page never sees one. */
const hidingSaved = (form: Awaited<ReturnType<IssueTrackerAdapter["setup"]["fields"]>>, answers: SetupValues, sent: SetupValues, adapter: IssueTrackerAdapter) => {
  const saved = (adapter.setup.secrets ?? []).filter((key) => !sent[key]?.length).map((key) => answers[key]).filter((value): value is string => typeof value === "string" && value.length > 0);
  const leaks = (url: string) => saved.some((secret) => url.includes(secret) || url.includes(encodeURIComponent(secret)));
  return {
    ...form,
    fields: form.fields.map((field) => ({ ...field, link: field.link && !leaks(field.link.url) ? field.link : undefined, connect: field.connect && !leaks(field.connect.url) ? field.connect : undefined })),
  };
};

export const ticketFields = async ({ source, repositoryId, values, replaces }: Answers) => {
  const saved = await replaced(replaces, source, repositoryId);
  const adapter = adapterFor(source);
  const answers = withSaved(adapter, values, saved?.config);
  return hidingSaved(await adapter.setup.fields(answers, (await chosen(repositoryId)).repository), answers, values, adapter);
};

/** A saved source as the form shows it to be changed: its answers without the secret ones, its approvers and its task types' labels. */
export const editTickets = async ({ id }: { id: string }) => {
  const connection = await prisma.integrationConnection.findFirst({ where: { id, enabled: true, type: { in: trackerIntegrationTypes() } } });
  if (!connection) throw AppError.notFound("No such ticket source");
  const adapter = adapterFor(connection.type);
  const config = openIntegrationConfig(connection.encryptedConfig);
  const repositoryId = String(config.repositoryId);
  const secrets = adapter.setup.secrets ?? [];
  const answers = Object.fromEntries(Object.entries(config).filter(([, value]) => isAnswer(value))) as SetupValues;
  const form = hidingSaved(await adapter.setup.fields(answers, (await chosen(repositoryId)).repository), answers, {}, adapter);
  const values = Object.fromEntries(form.fields.filter((field) => field.kind !== "secret" && !secrets.includes(field.key) && answers[field.key] !== undefined).map((field) => [field.key, answers[field.key]]));
  const approvers = Array.isArray(config.approvers) ? config.approvers.join(",") : "";
  return { id: connection.id, source: connection.type, repositoryId, values, approvers, taskTypes: typedLabels(config.taskTypes), form };
};

/** Another enabled connection picking up the same tickets, in any project; the one being changed does not count. */
const takenBy = async (adapter: IssueTrackerAdapter, source: string, own: { projectId: string; name: string }, replacing?: string) => {
  const others = await prisma.integrationConnection.findMany({ where: { enabled: true, type: adapter.type } });
  return others.some(
    (other) => other.id !== replacing && !(other.projectId === own.projectId && other.name === own.name) && adapter.setup.source(openIntegrationConfig(other.encryptedConfig)) === source,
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
const prepare = async ({ source, repositoryId, values, approvers, taskTypes = {}, replaces }: Answers & Settings) => {
  const adapter = adapterFor(source);
  const { project, repository } = await chosen(repositoryId);
  // Each project runs its own agent: without one, every ticket picked up here would fail.
  if (!project.agents.length) throw AppError.badRequest("Add a model first: tickets picked up now would have no model to work with");
  const saved = await replaced(replaces, source, repositoryId);
  const config = {
    ...adapter.setup.config(withSaved(adapter, values, saved?.config), repository),
    approvers: approvers.split(",").map((name) => name.trim()).filter(Boolean),
    taskTypes: parseTaskTypeLabels(taskTypes),
  };
  const repeated = repeatedLabel(config.taskTypes);
  if (repeated) throw AppError.badRequest(`The label "${repeated}" is given to two task types; a label can mark one only`);
  // A map the schema refuses would be read back as none, and the next change would wipe it.
  if (!taskTypeLabelsSchema.safeParse(config.taskTypes).success) throw AppError.badRequest("Task type labels: at most 20 labels per type, each at most 50 characters");
  if (!adapter.configSchema.safeParse(config).success) throw AppError.badRequest("Fill in every field first");
  const picks = adapter.setup.source(config);
  const own = { projectId: project.id, name: picks };
  if (await takenBy(adapter, picks, own, saved?.id)) throw AppError.conflict("Those tickets are already picked up by another connection");
  let waiting: number;
  try {
    waiting = (await adapter.fetchEligibleItems(config)).items.length;
  } catch (error) {
    console.warn(`${adapter.setup.name} setup: ${describeError(error)}`);
    throw error instanceof AppError ? error : AppError.badRequest(`${adapter.setup.name} could not be read with these settings`);
  }
  // Same board and label: the saved source itself changes, keeping its id and name (the e2e setup finds its own by name).
  const inPlace = saved && adapter.setup.source(saved.config) === picks ? saved.id : undefined;
  return { adapter, config, own, waiting, replacing: saved?.id, inPlace };
};

/** `same`: a change that keeps the saved source's board and label, whose tickets are already being picked up. */
export const checkTickets = async (answers: Answers & Settings) => {
  const { waiting, inPlace } = await prepare(answers);
  return { waiting, same: Boolean(inPlace) };
};

/** `confirmed` is the count the person was shown: what picks tickets up is saved only for that many. */
export const saveTickets = async ({ confirmed, ...answers }: Answers & Settings & { confirmed: string }) => {
  const { adapter, config, own, waiting, replacing, inPlace } = await prepare(answers);
  if (String(waiting) !== confirmed) throw AppError.conflict(`${waiting} tickets carry the label now, not ${confirmed}: check again`);
  const encryptedConfig = sealIntegrationConfig(config);
  if (inPlace) await prisma.integrationConnection.update({ where: { id: inPlace }, data: { encryptedConfig, lastError: null } });
  else {
    const kept = await prisma.integrationConnection.upsert({
      where: { projectId_type_name: { ...own, type: adapter.type } },
      create: { ...own, type: adapter.type, encryptedConfig },
      update: { encryptedConfig, enabled: true, lastError: null },
    });
    // A changed label or board is another source: the one it replaces stops.
    if (replacing && replacing !== kept.id) await prisma.integrationConnection.updateMany({ where: { id: replacing }, data: { enabled: false } });
  }
  return { ...(await ticketSetup()), waiting };
};

/** Stops a source: disabled, not deleted. */
export const removeTickets = async ({ id }: { id: string }) => {
  const { count } = await prisma.integrationConnection.updateMany({ where: { id, type: { in: trackerIntegrationTypes() } }, data: { enabled: false } });
  if (!count) throw AppError.notFound("No such ticket source");
  return ticketSetup();
};
