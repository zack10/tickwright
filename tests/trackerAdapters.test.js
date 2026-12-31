const assert = require("node:assert/strict");
const test = require("node:test");

const { readyListIds, toWorkItems, trelloAdapter } = require("../dist/integrations/trelloAdapter");
const {
  getTrackerAdapter,
  getTrackerAdapterForSystem,
  registerTrackerAdapter,
  trackerIntegrationTypes,
} = require("../dist/integrations/trackerRegistry");
const github = require("../dist/integrations/githubIssuesAdapter");

const card = (overrides = {}) => ({
  id: "card-1",
  name: "Fix login bug",
  desc: "Users get 500 on /login",
  url: "https://trello.com/c/abc",
  idList: "list-1",
  labels: [{ name: "Agent" }],
  ...overrides,
});
const config = { boardId: "board-1", eligibleLabel: "agent" };
const READY = new Set(["list-1"]);

test("Trello revision hash is unchanged by the adapter refactor", () => {
  // Pinned from the pre-refactor formula. If this fails, every existing card
  // gets a new execution idempotency key and is re-run.
  const [item] = toWorkItems([card()], config, READY);
  assert.equal(
    item.revisionHash,
    "c7e63005e826ae4df14c0623bcfb7258c5bac9c0eae6142488425949ffafd131",
  );
});

test("Trello revision hash ignores label fields that change with other cards", () => {
  const label = (uses, color) => ({ id: "label-1", name: "Agent", uses, color });
  const [before] = toWorkItems([card({ labels: [label(10, "sky")] })], config, READY);
  const [after] = toWorkItems([card({ labels: [label(11, "green")] })], config, READY);
  const [renamed] = toWorkItems([card({ labels: [{ ...label(11), name: "agent" }] })], config, READY);
  assert.equal(after.revisionHash, before.revisionHash);
  assert.notEqual(renamed.revisionHash, before.revisionHash);
});

test("Trello adapter keeps only cards with the eligible label (case-insensitive)", () => {
  const items = toWorkItems(
    [card(), card({ id: "card-2", labels: [{ name: "Other" }] }), card({ id: "card-3", labels: [] })],
    config,
    READY,
  );
  assert.deepEqual(
    items.map((item) => item.externalId),
    ["card-1"],
  );
});

test("a labelled card outside the ready lists, such as one in Backlog, is not picked up", () => {
  const items = toWorkItems([card(), card({ id: "card-2", idList: "backlog" })], config, READY);
  assert.deepEqual(items.map((item) => item.externalId), ["card-1"]);
});

test("ready lists are found by name, ignoring case, and a name the board lacks is an error", () => {
  const lists = [{ id: "list-1", name: "Ready for Agent" }, { id: "list-2", name: "Ready for dev" }, { id: "list-3", name: "Backlog" }];
  assert.deepEqual([...readyListIds(lists, ["ready for agent", "Ready for Dev"])], ["list-1", "list-2"]);
  assert.throws(() => readyListIds(lists, ["Ready"]), /Trello list "Ready" is not on the board \(lists: Ready for Agent, Ready for dev, Backlog\)/);
  // A connection stored before ready lists existed picks up nothing until it names them.
  assert.throws(() => readyListIds(lists, undefined), /names no ready lists/);
});

test("Trello adapter maps cards to the normalized work item shape", () => {
  const [item] = toWorkItems([card()], config, READY);
  assert.deepEqual(
    { ...item, revisionHash: undefined, rawSnapshot: undefined },
    {
      externalId: "card-1",
      boardId: "board-1",
      title: "Fix login bug",
      description: "Users get 500 on /login",
      labels: [{ name: "Agent" }],
      sourceUrl: "https://trello.com/c/abc",
      revisionHash: undefined,
      rawSnapshot: undefined,
    },
  );
});

test("registry resolves Trello by integration type and external system", () => {
  assert.equal(getTrackerAdapter("TRELLO"), trelloAdapter);
  assert.equal(getTrackerAdapterForSystem("TRELLO"), trelloAdapter);
  assert.deepEqual(trackerIntegrationTypes(), ["TRELLO", "GITHUB_ISSUES"]);
});

test("registry treats non-tracker integrations as unsupported for sync", () => {
  assert.equal(getTrackerAdapter("GITHUB"), undefined);
  assert.equal(getTrackerAdapterForSystem("JIRA"), undefined);
});

test("new adapters plug in through registerTrackerAdapter", () => {
  const fake = {
    type: "FAKE",
    externalSystem: "FAKE",
    fetchEligibleItems: async () => ({ repositoryId: "r", items: [] }),
    comment: async () => undefined,
  };
  registerTrackerAdapter(fake);
  assert.equal(getTrackerAdapter("FAKE"), fake);
  assert.equal(getTrackerAdapterForSystem("FAKE"), fake);
  assert.ok(trackerIntegrationTypes().includes("FAKE"));
});

test("a Trello connection must name its key, token, board, label, ready lists and repository", () => {
  const good = { apiKey: "k", token: "t", boardId: "b", eligibleLabel: "agent", eligibleLists: ["Ready for Agent"], repositoryId: "6f1c1b2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b", approvers: ["alice"] };
  assert.equal(trelloAdapter.configSchema.safeParse(good).success, true);
  for (const key of ["apiKey", "token", "boardId", "eligibleLabel", "eligibleLists", "repositoryId"]) {
    const { [key]: _omitted, ...missing } = good;
    assert.equal(trelloAdapter.configSchema.safeParse(missing).success, false, key);
  }
  assert.equal(trelloAdapter.configSchema.safeParse({ ...good, repositoryId: "not-a-uuid" }).success, false);
  assert.equal(trelloAdapter.configSchema.safeParse({ ...good, eligibleLists: [] }).success, false, "at least one ready list");
});

test("creating a connection with a config its adapter rejects answers 400 and stores nothing", async () => {
  process.env.ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const prisma = require("../dist/db").default;
  const { createIntegration } = require("../dist/controllers/executionController");
  const real = prisma.integrationConnection;
  const created = [];
  prisma.integrationConnection = { create: async ({ data }) => (created.push(data), { id: "c1", ...data }) };
  const call = (config) =>
    new Promise((resolve) => {
      const res = { status: () => res, json: (body) => resolve({ body }) };
      createIntegration({ body: { projectId: "p", type: "TRELLO", name: "n", config } }, res, (error) => resolve({ error }));
    });
  try {
    const rejected = await call({ apiKey: "k", token: "t", eligibleLabel: "agent" });
    assert.equal(rejected.error.statusCode, 400);
    assert.match(rejected.error.message, /Invalid TRELLO connection config: .*boardId/);
    assert.equal(created.length, 0);
    const accepted = await call({ apiKey: "k", token: "t", boardId: "b", eligibleLabel: "agent", eligibleLists: ["Ready"], repositoryId: "6f1c1b2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b" });
    assert.equal(accepted.error, undefined);
    assert.equal(created.length, 1);
  } finally {
    prisma.integrationConnection = real;
  }
});

test("updating a connection merges the given settings into the stored config, checks the result, and returns no secrets", async () => {
  process.env.ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const prisma = require("../dist/db").default;
  const { updateIntegration } = require("../dist/controllers/executionController");
  const { openIntegrationConfig, sealIntegrationConfig } = require("../dist/services/integrationConfigService");
  const real = prisma.integrationConnection;
  // Stored before ready lists existed.
  const stored = { apiKey: "k", token: "secret-token", boardId: "b", eligibleLabel: "agent", repositoryId: "6f1c1b2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b", approvers: ["alice"] };
  let row = { id: "c1", type: "TRELLO", name: "n", enabled: true, encryptedConfig: sealIntegrationConfig(stored) };
  prisma.integrationConnection = {
    findUnique: async () => row,
    update: async ({ data }) => (row = { ...row, ...data }),
    findMany: async () => [],
  };
  const call = (body) =>
    new Promise((resolve) => {
      const res = { status: () => res, json: (sent) => resolve({ sent }) };
      updateIntegration({ params: { id: "c1" }, body }, res, (error) => resolve({ error }));
    });
  try {
    const rejected = await call({ config: { eligibleLists: [] } });
    assert.equal(rejected.error.statusCode, 400);
    assert.deepEqual(openIntegrationConfig(row.encryptedConfig), stored, "a rejected change stores nothing");

    const { sent, error } = await call({ config: { eligibleLists: ["Ready for Agent"] } });
    assert.equal(error, undefined);
    assert.deepEqual(openIntegrationConfig(row.encryptedConfig), { ...stored, eligibleLists: ["Ready for Agent"] });
    assert.doesNotMatch(JSON.stringify(sent), /secret-token|ciphertext/);
  } finally {
    prisma.integrationConnection = real;
  }
});

const issue = (overrides = {}) => ({
  number: 7,
  title: "Fix login bug",
  body: "Users get 500 on /login",
  html_url: "https://github.com/acme/shop/issues/7",
  labels: [{ id: 1, name: "Agent" }],
  ...overrides,
});
const issuesConfig = { owner: "Acme", repo: "Shop", eligibleLabel: "agent" };

test("GitHub issues with the eligible label become tickets whose ids name their repository", () => {
  const [item, ...rest] = github.toWorkItems([issue(), issue({ number: 8, labels: [] })], issuesConfig);
  assert.equal(rest.length, 0);
  assert.equal(item.externalId, "acme/shop#7");
  assert.equal(item.boardId, "acme/shop");
  assert.equal(item.description, "Users get 500 on /login");
});

test("a labelled pull request is never a GitHub ticket", () => {
  assert.deepEqual(github.toWorkItems([issue({ pull_request: {} })], issuesConfig), []);
});

test("a GitHub ticket is planned again when its text changes, not when it is relabelled or replied to", () => {
  const hash = (changes) => github.toWorkItems([issue(changes)], issuesConfig)[0].revisionHash;
  // Pinned: changing the formula re-runs every existing issue.
  assert.equal(hash(), "228d62def3d3ae2877cc21b4b4ab497f735882d42f2156c176dec6eac04701d1");
  assert.equal(hash({ labels: [{ id: 1, name: "Agent" }, { id: 2, name: "in progress" }], updated_at: "2026-12-13T00:00:00Z", comments: 3 }), hash());
  assert.notEqual(hash({ title: "Fix logout bug" }), hash());
  assert.notEqual(hash({ body: "Users get 404" }), hash());
});

test("GitHub replies are read oldest first and are posted to the repository the ticket id names", () => {
  const replies = github.toComments([
    { id: 2, body: "/approve", created_at: "2026-12-13T11:00:00Z", user: { id: 5, login: "zack" } },
    { id: 1, body: null, created_at: "2026-12-13T10:00:00Z", user: null },
  ]);
  assert.deepEqual(replies.map((reply) => [reply.id, reply.authorId, reply.authorName, reply.text]), [["1", "", "", ""], ["2", "5", "zack", "/approve"]]);
  assert.equal(github.issueUrl("acme/shop#7"), "https://api.github.com/repos/acme/shop/issues/7");
  assert.throws(() => github.issueUrl("5f2c9a"), /Not a GitHub issue id/);
});

test("a GitHub Issues connection needs a repository and a label GitHub can filter on", () => {
  const valid = { installationId: "1", owner: "acme", repo: "shop", eligibleLabel: "agent", repositoryId: "7b0f1c52-3a0e-4a53-9a1e-0f3f7c1d2e11" };
  const accepts = (changes) => github.githubIssuesAdapter.configSchema.safeParse({ ...valid, ...changes }).success;
  assert.ok(accepts({}));
  assert.ok(!accepts({ eligibleLabel: "a,b" }));
  assert.ok(!accepts({ repo: "shop/../other" }));
  assert.ok(!accepts({ owner: undefined }));
});

test("only GitHub issues are closed by a merge, through a line naming the issue's repository", () => {
  assert.equal(github.githubIssuesAdapter.closing.line("acme/shop#7"), "Closes acme/shop#7");
  assert.equal(trelloAdapter.closing, undefined);
});

test("a Trello comment shows file names as text, since Trello links names that end like a web address", async (t) => {
  const axios = require("axios");
  const post = axios.post;
  t.after(() => (axios.post = post));
  let sent;
  axios.post = async (_url, _body, { params }) => (sent = params.text);
  const posted = async (text) => (await trelloAdapter.comment({ apiKey: "k", token: "t", boardId: "b", eligibleLabel: "l", eligibleLists: ["r"], repositoryId: "11111111-1111-4111-8111-111111111111" }, "c", text), sent);
  assert.equal(await posted("**Changed:** CHANGELOG.md, .github/workflows/ci.yml, web/src/*.test.ts."), "**Changed:** `CHANGELOG.md`, `.github/workflows/ci.yml`, `web/src/*.test.ts`.");
  assert.equal(await posted("**README.md** (docs/a.md)"), "**`README.md`** (`docs/a.md`)");
  for (const same of [
    "Reply `/approve` to go ahead. — Tickwright",
    "`README.md` is code already\n```\nREADME.md\n```",
    "Pull request: https://github.com/acme/shop/pull/7 and [notes](https://acme.dev/README.md)",
    "e.g. 2.5 million, v1.2.3, and/or",
  ])
    assert.equal(await posted(same), same);
});
