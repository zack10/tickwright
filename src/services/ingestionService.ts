import { ExternalSystem } from "@prisma/client";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { describeError } from "../utils/safeError";
import {
  getTrackerAdapter,
  getTrackerAdapterForSystem,
} from "../integrations/trackerRegistry";
import { createExecution } from "./executionService";
import { openIntegrationConfig } from "./integrationConfigService";
import { collectTicketFeedback } from "./feedbackIntake";
import { startFollowUps } from "./followUps";
import { handleTicketReplies, signed } from "./ticketConversation";

/**
 * Pulls eligible tickets from a tracker connection, upserts them as work
 * items, and creates (idempotently) an execution per ticket revision.
 */
export const syncIntegrationConnection = async (connectionId: string) => {
  const connection = await prisma.integrationConnection.findUniqueOrThrow({
    where: { id: connectionId },
  });
  const adapter = getTrackerAdapter(connection.type);
  if (!adapter)
    throw AppError.badRequest(
      `Integration type ${connection.type} is not an issue tracker and cannot be synced`,
    );

  const trackerConfig = openIntegrationConfig(connection.encryptedConfig);
  // A failed fetch (a renamed ready list, a tracker outage) must not stop replies on running tickets being read.
  let fetchError: unknown;
  const { repositoryId, items } = await adapter.fetchEligibleItems(trackerConfig).catch((error: unknown) => {
    fetchError = error;
    return { repositoryId: "", items: [] };
  });
  let ingested = 0;
  for (const item of items) {
    const fields = {
      title: item.title,
      description: item.description,
      labels: item.labels,
      sourceUrl: item.sourceUrl,
      revisionHash: item.revisionHash,
      rawSnapshot: item.rawSnapshot,
    };
    const workItem = await prisma.workItem.upsert({
      where: {
        externalSystem_externalId: {
          externalSystem: adapter.externalSystem,
          externalId: item.externalId,
        },
      },
      create: {
        ...fields,
        externalSystem: adapter.externalSystem,
        externalId: item.externalId,
        boardId: item.boardId,
        projectId: connection.projectId,
      },
      update: fields,
    });
    // A ticket whose run opened its PR is done: moving the card to Done must not plan it again (limitation 69).
    const finished = await prisma.execution.findFirst({
      where: { workItemId: workItem.id, status: "COMPLETED" },
      select: { id: true },
    });
    if (finished) continue;
    const ticket = { title: item.title, description: item.description };
    const { replaced } = await createExecution({
      projectId: connection.projectId,
      repositoryId,
      workItemId: workItem.id,
      revisionHash: item.revisionHash,
      ticket,
    });
    // Once: the next poll finds the new execution by its key.
    if (replaced)
      await commentOnWorkItem(connection.projectId, workItem, formatTicketChange(replaced.ticket, ticket)).catch((error) =>
        console.error(`Ticket change note failed for ${workItem.id}: ${describeError(error)}`),
      );
    ingested++;
  }
  // Decisions approvers replied on tickets since the last poll.
  await handleTicketReplies(adapter, trackerConfig);
  // Approvers' feedback on tickets whose pull request is open.
  if (await collectTicketFeedback(adapter, trackerConfig)) await startFollowUps();
  // The poller records it as the connection's lastError.
  if (fetchError) throw fetchError;
  await prisma.integrationConnection.update({
    where: { id: connectionId },
    data: { lastSyncedAt: new Date(), lastError: null },
  });
  return { ingested };
};

/**
 * Posts a comment on the source ticket through the project's enabled
 * connection for that tracker. No-op when no adapter or connection exists.
 */
const MAX_CHANGED_LINES = 20;

/**
 * The note posted when an edit replaced a plan: the lines removed and added, quoted so none can
 * read as a command (row 96). Lines are compared as a set: moving one is no change.
 */
export const formatTicketChange = (
  before: { title: string; description: string | null },
  after: { title: string; description: string | null },
) => {
  const lines = (ticket: typeof before) => [ticket.title, ...(ticket.description ?? "").split(/\r?\n/)].map((line) => line.trim()).filter(Boolean);
  const old = lines(before);
  const now = lines(after);
  const changed = [
    ...old.filter((line) => !now.includes(line)).map((line) => `> − ${line.slice(0, 200)}`),
    ...now.filter((line) => !old.includes(line)).map((line) => `> + ${line.slice(0, 200)}`),
  ];
  return [
    "**The ticket changed, so I've stopped the earlier plan and I'm planning again from the new text.** I'll post the new plan here for approval.",
    ...(changed.length
      ? ["", "What changed:", ...changed.slice(0, MAX_CHANGED_LINES), ...(changed.length > MAX_CHANGED_LINES ? [`> … and ${changed.length - MAX_CHANGED_LINES} more lines`] : [])]
      : []),
  ].join("\n");
};

export const commentOnWorkItem = async (
  projectId: string,
  workItem: { externalSystem: ExternalSystem; externalId: string },
  text: string,
) => {
  const adapter = getTrackerAdapterForSystem(workItem.externalSystem);
  if (!adapter) return;
  const connection = await prisma.integrationConnection.findFirst({
    where: { projectId, type: adapter.type, enabled: true },
  });
  if (!connection) return;
  await adapter.comment(
    openIntegrationConfig(connection.encryptedConfig),
    workItem.externalId,
    signed(text),
  );
};
