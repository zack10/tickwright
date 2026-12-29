const assert = require("node:assert/strict");
const test = require("node:test");

process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const prisma = require("../dist/db").default;
const { registerTrackerAdapter } = require("../dist/integrations/trackerRegistry");
const { sealIntegrationConfig } = require("../dist/services/integrationConfigService");
const { syncIntegrationConnection } = require("../dist/services/ingestionService");

let lastUpserts = [];
let lastEvents = [];
let lastComments = [];
// A fake tracker with two eligible tickets; Prisma is stubbed, so no database is needed.
const setup = (completedWorkItems, { seenAt = new Date(0), policy = null, after = {} } = {}) => {
  const item = (id) => ({ externalId: id, boardId: "b", title: id, description: "", labels: [], sourceUrl: "", revisionHash: `moved-${id}`, rawSnapshot: {} });
  const comments = [];
  registerTrackerAdapter({
    type: "TRELLO",
    externalSystem: "TRELLO",
    fetchEligibleItems: async () => ({ repositoryId: "repo", items: [item("merged"), item("open")] }),
    comment: async (_config, id, text) => void comments.push([id, text]),
  });
  const created = [];
  lastComments = comments;
  prisma.integrationConnection = {
    findUniqueOrThrow: async () => ({ id: "c", type: "TRELLO", projectId: "p", encryptedConfig: sealIntegrationConfig({ repositoryId: "repo" }) }),
    findFirst: async () => ({ encryptedConfig: sealIntegrationConfig({}) }),
    update: async () => ({}),
  };
  // The root whose PR opened: planned from `after.planned` (default: the card's text), told of `after.told`, closed when `after.closed`.
  const events = [];
  lastEvents = events;
  prisma.$transaction = async (fn) =>
    fn({
      $queryRaw: async () => [],
      execution: { findUniqueOrThrow: async () => ({ id: "done", workItemId: "wi-merged", correlationId: "c", ticketTitle: after.planned ?? "merged", ticketDescription: "", workItem: {} }) },
      executionEvent: {
        findFirst: async (args) => (args.where.type === "TICKET_EDITED_AFTER_PULL_REQUEST" ? (after.told ? { id: "told" } : null) : null),
        create: async ({ data }) => (events.push(data), {}),
        count: async () => (after.closed ? 1 : 0),
      },
    });
  const upserts = [];
  prisma.workItem = {
    findUnique: async () => ({ revisionHash: "moved-open" }),
    upsert: async (args) => (upserts.push(args), { id: `wi-${args.create.externalId}`, externalSystem: "TRELLO", externalId: args.create.externalId, revisionSeenAt: seenAt }),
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
  assert.deepEqual(lastComments, [], "moving the card, same text: nothing to say");
});

test("an edit after the ticket's pull request opened is not planned, and the ticket is told once how to have it made", async () => {
  const created = setup(["wi-merged"], { after: { planned: "merged, before the edit" } });
  await syncIntegrationConnection("c");
  assert.deepEqual(created, ["wi-open:moved-open"], "no execution for the edited ticket");
  assert.deepEqual(lastEvents.map((e) => [e.type, e.payload]), [["TICKET_EDITED_AFTER_PULL_REQUEST", { revisionHash: "moved-merged" }]]);
  const [[card, note]] = lastComments;
  assert.equal(card, "merged");
  assert.match(note, /^\*\*The ticket was edited after its pull request opened\.\*\*[\s\S]*> − merged, before the edit\n> \+ merged[\s\S]*reply here with what should change/);

  setup(["wi-merged"], { after: { planned: "merged, before the edit", told: true } });
  await syncIntegrationConnection("c");
  assert.deepEqual(lastComments, [], "later polls of the same version say nothing");

  setup(["wi-merged"], { after: { planned: "merged, before the edit", closed: true } });
  await syncIntegrationConnection("c");
  assert.match(lastComments[0][1], /edited after its pull request was closed[\s\S]*open a new ticket\.\n\n— Tickwright$/);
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

test("a polled ticket's execution records the type its labels name in the source's setting", async () => {
  setup([], { policy: { ticketSettleSeconds: 0 } });
  registerTrackerAdapter({
    type: "TRELLO",
    externalSystem: "TRELLO",
    fetchEligibleItems: async () => ({ repositoryId: "repo", items: [{ externalId: "card", boardId: "b", title: "Add CSV export", description: "", labels: [{ name: "agent" }, { name: "Enhancement" }], sourceUrl: "", revisionHash: "r1", rawSnapshot: {} }] }),
    comment: async () => {},
  });
  prisma.integrationConnection.findUniqueOrThrow = async () => ({ id: "c", type: "TRELLO", projectId: "p", encryptedConfig: sealIntegrationConfig({ repositoryId: "repo", taskTypes: { feature: ["enhancement"] } }) });
  prisma.execution.findUnique = async () => null;
  const created = [];
  prisma.$transaction = async (fn) =>
    fn({
      $queryRaw: async () => [],
      repository: { findUnique: async () => ({ executionPolicy: null }) },
      execution: { findFirst: async () => null, create: async ({ data }) => (created.push(data), { id: "new", correlationId: "c" }) },
      executionEvent: { findFirst: async () => null, create: async () => ({}) },
      outboxEvent: { create: async () => ({}) },
    });
  await syncIntegrationConnection("c");
  assert.deepEqual(created.map((data) => data.taskType), ["feature"]);
});
