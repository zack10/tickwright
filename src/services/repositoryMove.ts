// Moves a repository to another project, with its ticket sources and the connection to its code host.
// Its past runs stay where they ran, so their tokens and cost are still counted there.
import { isDeepStrictEqual } from "node:util";
import { IntegrationConnection, Prisma } from "@prisma/client";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { trackerIntegrationTypes } from "../integrations/trackerRegistry";
import { ENDED } from "./executionService";
import { openIntegrationConfig } from "./integrationConfigService";

// One connection that cannot be read picks up nothing and must not stop a move.
const configOf = (connection: IntegrationConnection) => {
  try {
    return openIntegrationConfig(connection.encryptedConfig);
  } catch {
    return undefined;
  }
};

export const moveRepository = ({ repositoryId, projectId }: { repositoryId: string; projectId: string }) =>
  prisma.$transaction(async (tx) => {
    // A run that starts takes this row too (executionService.ts): it is seen here, or it starts in the new project.
    await tx.$queryRaw`SELECT id FROM "Repository" WHERE id = ${repositoryId} FOR UPDATE`;
    const repository = await tx.repository.findUnique({ where: { id: repositoryId }, include: { connection: true } });
    if (!repository) throw AppError.notFound("No such repository");
    if (repository.projectId === projectId) throw AppError.badRequest("The repository is already in that project");
    const host = repository.connection;
    // Two leaving one connection take turns: at once, each would see the other still using it and leave it behind.
    if (host) await tx.$queryRaw`SELECT id FROM "IntegrationConnection" WHERE id = ${host.id} FOR UPDATE`;
    const target = await tx.project.findUnique({ where: { id: projectId }, include: { agents: { select: { id: true } }, integrations: true } });
    if (!target) throw AppError.notFound("Project not found");
    if (await tx.execution.count({ where: { repositoryId, status: { notIn: ENDED } } })) throw AppError.conflict("A run of this repository has not ended yet. Move it once it has.");

    // Stopped ones too: changing one later must find it beside its repository, and the old project can then be deleted.
    const sources = (await tx.integrationConnection.findMany({ where: { type: { in: trackerIntegrationTypes() } } })).filter((source) => configOf(source)?.repositoryId === repositoryId);
    if (!target.agents.length && sources.some((source) => source.enabled)) throw AppError.badRequest(`Choose a model for ${target.name} first: this repository's tickets would have no model to work with`);

    // A name is used once per project and type.
    const taken = new Set(target.integrations.map(({ type, name }) => `${type} ${name}`));
    const freeName = ({ type, name }: IntegrationConnection) => {
      let free = name;
      for (let n = 2; taken.has(`${type} ${free}`); n++) free = `${name} (${n})`;
      taken.add(`${type} ${free}`);
      return free;
    };
    const take = (connection: IntegrationConnection) => tx.integrationConnection.update({ where: { id: connection.id }, data: { projectId, name: freeName(connection) } });
    for (const source of sources) if (source.projectId !== projectId) await take(source);

    // Repositories of one installation share a connection: the last one to leave takes it along.
    let connectionId = repository.connectionId;
    if (host && host.projectId !== projectId) {
      const config = configOf(host);
      const same = config && target.integrations.find((other) => other.type === host.type && isDeepStrictEqual(configOf(other), config));
      const shared = (await tx.repository.count({ where: { connectionId: host.id, id: { not: repositoryId } } })) > 0;
      if (same) connectionId = same.id;
      else if (shared) connectionId = (await tx.integrationConnection.create({ data: { projectId, type: host.type, name: freeName(host), encryptedConfig: host.encryptedConfig as Prisma.InputJsonValue } })).id;
      else await take(host);
      if (same && !shared) await tx.integrationConnection.delete({ where: { id: host.id } });
    }
    await tx.repository.update({ where: { id: repositoryId }, data: { projectId, connectionId } });
  });
