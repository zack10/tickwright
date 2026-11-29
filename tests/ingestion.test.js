const assert = require("node:assert/strict");
const test = require("node:test");

process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const prisma = require("../dist/db").default;
const { registerTrackerAdapter } = require("../dist/integrations/trackerRegistry");
const { sealIntegrationConfig } = require("../dist/services/integrationConfigService");
const { syncIntegrationConnection } = require("../dist/services/ingestionService");

let lastUpserts = [];
// A fake tracker with two eligible tickets; Prisma is stubbed, so no database is needed.
const setup = (completedWorkItems, { seenAt = new Date(0), policy = null } = {}) => {
  const item = (id) => ({ externalId: id, boardId: "b", title: id, description: "", labels: [], sourceUrl: "", revisionHash: `moved-${id}`, rawSnapshot: {} });
  registerTrackerAdapter({
    type: "TRELLO",
    externalSystem: "TRELLO",
    fetchEligibleItems: async () => ({ repositoryId: "repo", items: [item("merged"), item("open")] }),
  });
  const created = [];
  prisma.integrationConnection = {
    findUniqueOrThrow: async () => ({ id: "c", type: "TRELLO", projectId: "p", encryptedConfig: sealIntegrationConfig({ repositoryId: "repo" }) }),
    update: async () => ({}),
  };
  const upserts = [];
  prisma.workItem = {
    findUnique: async () => ({ revisionHash: "moved-open" }),
    upsert: async (args) => (upserts.push(args), { id: `wi-${args.create.externalId}`, revisionSeenAt: seenAt }),
  };
  prisma.repository = { findUnique: async () => ({ executionPolicy: policy }) };
  lastUpserts = upserts;
  prisma.execution = {
    findFirst: async ({ where }) => (where.status === "COMPLETED" && completedWorkItems.includes(where.workItemId) ? { id: "done" } : null),
    // An existing execution per key, so createExecution returns it instead of writing.
    findUnique: async ({ where }) => {
      created.push(where.idempotencyKey);
      return { id: where.idempotencyKey };
    },
  };
  return created;
};

test("a ticket whose run opened its PR is not run again when the card changes, as moving it to Done does", async () => {
  const created = setup(["wi-merged"]);
  assert.deepEqual(await syncIntegrationConnection("c"), { ingested: 1 });
  assert.deepEqual(created, ["wi-open:moved-open"]);
});

test("a ticket whose text changed less than the settle time ago waits for a later poll, so separate saves are one edit", async () => {
  const created = setup([], { seenAt: new Date(Date.now() - 30_000) });
  assert.deepEqual(await syncIntegrationConnection("c"), { ingested: 0 });
  assert.deepEqual(created, [], "nothing is planned within the default 60 s");
  // Only a new version restarts the wait: "open" was seen with this version before, "merged" was not.
  assert.equal(lastUpserts.find((u) => u.create.externalId === "open").update.revisionSeenAt, undefined);
  assert.ok(lastUpserts.find((u) => u.create.externalId === "merged").update.revisionSeenAt instanceof Date);

  const settled = setup([], { seenAt: new Date(Date.now() - 61_000) });
  assert.deepEqual(await syncIntegrationConnection("c"), { ingested: 2 });
  assert.equal(settled.length, 2);

  const immediate = setup([], { seenAt: new Date(), policy: { ticketSettleSeconds: 0 } });
  assert.deepEqual(await syncIntegrationConnection("c"), { ingested: 2 }, "a repository can turn the wait off");
  assert.equal(immediate.length, 2);
});

test("when the tracker's tickets cannot be fetched, replies on running tickets are still read and the error is reported", async () => {
  setup([]);
  registerTrackerAdapter({
    type: "TRELLO",
    externalSystem: "TRELLO",
    fetchEligibleItems: async () => {
      throw new Error('Trello list "Ready for Agent" is not on the board');
    },
  });
  prisma.integrationConnection.findUniqueOrThrow = async () => ({
    id: "c",
    type: "TRELLO",
    projectId: "p",
    encryptedConfig: sealIntegrationConfig({ repositoryId: "repo", approvers: ["alice"] }),
  });
  const read = [];
  prisma.execution.findMany = async ({ where }) => (read.push(where.status), []);

  await assert.rejects(syncIntegrationConnection("c"), /"Ready for Agent" is not on the board/);
  // Plan and publish replies, then feedback on open pull requests.
  assert.equal(read.length, 2);
});
