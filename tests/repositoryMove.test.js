process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const prisma = require("../dist/db").default;
const { trackerFor } = require("../dist/integrations/trackerRegistry");
const { openIntegrationConfig, sealIntegrationConfig } = require("../dist/services/integrationConfigService");
const { moveRepository } = require("../dist/services/repositoryMove");

const connection = (id, projectId, type, name, config, enabled = true) => ({ id, projectId, type, name, enabled, encryptedConfig: sealIntegrationConfig(config) });

/** A small database: project "old" with two repositories on one GitHub connection, "new" with a model, "bare" without. */
const database = (t, more = {}) => {
  const db = {
    repositories: [{ id: "shop", projectId: "old", connectionId: "g" }, { id: "site", projectId: "old", connectionId: "g" }],
    connections: [connection("g", "old", "GITHUB", "GitHub 7", { installationId: "7" }), connection("t", "old", "TRELLO", "board", { repositoryId: "shop" }), connection("s", "old", "TRELLO", "site board", { repositoryId: "site" })],
    agents: { new: [{ id: "a" }], bare: [], old: [{ id: "b" }] },
    live: 0,
    ...more,
  };
  const byId = (rows, id) => rows.find((row) => row.id === id) ?? null;
  const tx = {
    $queryRaw: async () => [],
    repository: {
      findUnique: async ({ where }) => { const row = byId(db.repositories, where.id); return row && { ...row, connection: byId(db.connections, row.connectionId) }; },
      count: async ({ where }) => db.repositories.filter((row) => row.connectionId === where.connectionId && row.id !== where.id.not).length,
      update: async ({ where, data }) => Object.assign(byId(db.repositories, where.id), data),
    },
    project: { findUnique: async ({ where }) => (db.agents[where.id] ? { id: where.id, name: where.id, agents: db.agents[where.id], integrations: db.connections.filter((row) => row.projectId === where.id) } : null) },
    execution: { count: async ({ where }) => (assert.deepEqual(where.status.notIn, ["COMPLETED", "BLOCKED", "FAILED", "CANCELED"]), db.live) },
    integrationConnection: {
      findMany: async ({ where }) => db.connections.filter((row) => where.type.in.includes(row.type)),
      update: async ({ where, data }) => Object.assign(byId(db.connections, where.id), data),
      create: async ({ data }) => (db.connections.push({ id: "copy", enabled: true, ...data }), { id: "copy" }),
      delete: async ({ where }) => void db.connections.splice(db.connections.findIndex((row) => row.id === where.id), 1),
    },
  };
  const real = prisma.$transaction;
  prisma.$transaction = async (work) => work(tx);
  t.after(() => (prisma.$transaction = real));
  return { ...db, of: (project) => db.connections.filter((row) => row.projectId === project).map((row) => row.id).sort() };
};

test("a moved repository takes its own ticket source, and a copy of the GitHub connection another one still uses", async (t) => {
  const db = database(t);
  await moveRepository({ repositoryId: "shop", projectId: "new" });
  assert.deepEqual(db.repositories, [{ id: "shop", projectId: "new", connectionId: "copy" }, { id: "site", projectId: "old", connectionId: "g" }]);
  assert.deepEqual([db.of("new"), db.of("old")], [["copy", "t"], ["g", "s"]]);
  assert.deepEqual(openIntegrationConfig(db.connections.find((row) => row.id === "copy").encryptedConfig), { installationId: "7" });

  // The last one to leave uses the copy already there, and leaves nothing behind that would keep the old project from being deleted.
  await moveRepository({ repositoryId: "site", projectId: "new" });
  assert.equal(db.repositories[1].connectionId, "copy");
  assert.deepEqual([db.of("new"), db.of("old")], [["copy", "s", "t"], []]);
});

test("a connection only this repository uses moves itself, renamed when the other project has one of that name", async (t) => {
  const db = database(t, {
    repositories: [{ id: "shop", projectId: "old", connectionId: "g" }],
    connections: [connection("g", "old", "GITHUB", "GitHub", { installationId: "7" }), connection("h", "new", "GITHUB", "GitHub", { installationId: "8" }), connection("t", "old", "TRELLO", "board", { repositoryId: "shop" }, false), connection("u", "new", "TRELLO", "board", { repositoryId: "other" })],
  });
  await moveRepository({ repositoryId: "shop", projectId: "new" });
  assert.equal(db.repositories[0].connectionId, "g", "another installation's connection is never used in its place");
  assert.deepEqual(db.connections.map((row) => [row.id, row.projectId, row.name]), [["g", "new", "GitHub (2)"], ["h", "new", "GitHub"], ["t", "new", "board (2)"], ["u", "new", "board"]]);
});

test("a repository stays where it is while a run has not ended, or when its tickets would have no model", async (t) => {
  const db = database(t, { live: 1 });
  const before = structuredClone(db.repositories);
  await assert.rejects(moveRepository({ repositoryId: "shop", projectId: "new" }), /has not ended/);
  const idle = database(t);
  await assert.rejects(moveRepository({ repositoryId: "shop", projectId: "bare" }), /Choose a model for bare first/);
  await assert.rejects(moveRepository({ repositoryId: "shop", projectId: "old" }), /already in that project/);
  await assert.rejects(moveRepository({ repositoryId: "shop", projectId: "gone" }), /Project not found/);
  await assert.rejects(moveRepository({ repositoryId: "gone", projectId: "new" }), /No such repository/);
  assert.deepEqual([db.repositories, idle.repositories], [before, before]);
});

test("a ticket is answered through its own repository's source before another one of the project", async (t) => {
  const real = prisma.integrationConnection;
  t.after(() => (prisma.integrationConnection = real));
  prisma.integrationConnection = {
    findMany: async ({ where }) => {
      assert.deepEqual(where.project, { repositories: { some: { id: where.project.repositories.some.id } } }, "the project the repository is in now");
      return [connection("s", "p", "TRELLO", "a", { repositoryId: "site", token: "1" }), connection("t", "p", "TRELLO", "b", { repositoryId: "shop", token: "2" })];
    },
  };
  assert.equal((await trackerFor("shop", "TRELLO")).config.token, "2");
  assert.equal((await trackerFor("without one", "TRELLO")).config.token, "1");
  prisma.integrationConnection = { findMany: async () => [] };
  assert.equal(await trackerFor("shop", "TRELLO"), undefined);
});
