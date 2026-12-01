import { ExternalSystem } from "@prisma/client";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { describeError } from "../utils/safeError";
import {
  getTrackerAdapter,
  getTrackerAdapterForSystem,
} from "../integrations/trackerRegistry";
import { createExecution, recordEditAfterPullRequest } from "./executionService";
import { DEFAULT_TICKET_SETTLE_SECONDS, RepositoryPolicy } from "./agentGraph/repoPolicy";
import { openIntegrationConfig } from "./integrationConfigService";
import { collectTicketFeedback } from "./feedbackIntake";
import { startFollowUps } from "./followUps";
import { formatTicketChange, formatTicketEditedAfterPullRequest, formatTicketEditedDuringChange, handleRetryReplies, handleTicketReplies, signed } from "./ticketConversation";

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
  const repository = items.length ? await prisma.repository.findUnique({ where: { id: repositoryId }, select: { executionPolicy: true } }) : null;
  const settleSeconds = (repository?.executionPolicy as RepositoryPolicy | null)?.ticketSettleSeconds ?? DEFAULT_TICKET_SETTLE_SECONDS;
  for (const item of items) {
    const key = { externalSystem: adapter.externalSystem, externalId: item.externalId };
    const known = await prisma.workItem.findUnique({ where: { externalSystem_externalId: key }, select: { revisionHash: true } });
    const fields = {
      title: item.title,
      description: item.description,
      labels: item.labels,
      sourceUrl: item.sourceUrl,
      revisionHash: item.revisionHash,
      rawSnapshot: item.rawSnapshot,
      ...(known && known.revisionHash !== item.revisionHash ? { revisionSeenAt: new Date() } : {}),
    };
    const workItem = await prisma.workItem.upsert({
      where: {
        externalSystem_externalId: key,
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
    // Still being written (a title, then a description): a later poll acts on the whole edit (row 96).
    if (Date.now() - workItem.revisionSeenAt.getTime() < settleSeconds * 1000) continue;
    const ticket = { title: item.title, description: item.description };
    // A ticket whose run opened its PR is done: moving the card to Done must not plan it again (limitation 69).
    const finished = await prisma.execution.findFirst({
      where: { workItemId: workItem.id, status: "COMPLETED", parentExecutionId: null },
      select: { id: true },
    });
    if (finished) {
      // An edit is not planned either, but the ticket says so and how to have it made (row 96).
      const after = await recordEditAfterPullRequest(finished.id, item.revisionHash, ticket);
      if (after)
        await commentOnWorkItem(connection.projectId, workItem, formatTicketEditedAfterPullRequest(after.planned, ticket, after.closed)).catch((error) =>
          console.error(`Ticket change note failed for ${workItem.id}: ${describeError(error)}`),
        );
      continue;
    }
    const { replaced, edited } = await createExecution({
      projectId: connection.projectId,
      repositoryId,
      workItemId: workItem.id,
      revisionHash: item.revisionHash,
      ticket,
    });
    // Once: the next poll finds the new execution by its key, or the recorded edit.
    const note = replaced ? formatTicketChange(replaced.ticket, ticket) : edited ? formatTicketEditedDuringChange(edited.planned, ticket, edited.publishing) : "";
    if (note)
      await commentOnWorkItem(connection.projectId, workItem, note).catch((error) =>
        console.error(`Ticket change note failed for ${workItem.id}: ${describeError(error)}`),
      );
    ingested++;
  }
  // Decisions approvers replied on tickets since the last poll.
  await handleTicketReplies(adapter, trackerConfig);
  // /retry on tickets still in a ready list whose run failed or was blocked (row 100).
  await handleRetryReplies(adapter, trackerConfig, items.map((item) => item.externalId));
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
