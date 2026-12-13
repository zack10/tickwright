const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pr-outcomes-"));
process.env.ARTIFACT_ROOT = artifactRoot;
process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.GITHUB_APP_ID = "1";
process.env.GITHUB_APP_PRIVATE_KEY = require("node:crypto")
  .generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" });
const axios = require("axios");
const prisma = require("../dist/db").default;
const { getPullRequestOutcome } = require("../dist/integrations/githubApp");
const { registerSourceControlAdapter } = require("../dist/integrations/sourceControl");
const { filesChangedByPerson, recordPullRequestOutcomes } = require("../dist/services/pullRequestOutcomes");
const { registerTrackerAdapter } = require("../dist/integrations/trackerRegistry");
const { sealIntegrationConfig } = require("../dist/services/integrationConfigService");

// The agent's diff, and the same change as a host renders it: other index lines, hunk header and context.
const published = [
  "diff --git a/src/math.js b/src/math.js",
  "index 1111111..2222222 100644",
  "--- a/src/math.js",
  "+++ b/src/math.js",
  "@@ -1,3 +1,3 @@",
  " function add(a, b) {",
  "-  return a - b;",
  "+  return a + b;",
  " }",
  "",
].join("\n");
const rendered = published.replace("index 1111111..2222222", "index 1111111abc..2222222def").replace("@@ -1,3 +1,3 @@", "@@ -1,3 +1,3 @@ module");

test("the same change rendered by another tool is merged as written", () => {
  assert.deepEqual(filesChangedByPerson(published, rendered), []);
  assert.deepEqual(filesChangedByPerson(published, rendered.replaceAll("\n", "\r\n")), []);
});

test("a file the person edited or added is listed as changed by the person", () => {
  const edited = rendered.replace("+  return a + b;", "+  return b + a;");
  const added = `${rendered}diff --git a/test/math.test.js b/test/math.test.js\nnew file mode 100644\n--- /dev/null\n+++ b/test/math.test.js\n@@ -0,0 +1 @@\n+test();\n`;
  assert.deepEqual(filesChangedByPerson(published, edited), ["src/math.js"]);
  assert.deepEqual(filesChangedByPerson(published, added), ["test/math.test.js"]);
  assert.deepEqual(filesChangedByPerson(published, ""), ["src/math.js"]);
});

test("a binary file counts as unchanged however each tool renders it", () => {
  const ours = "diff --git a/logo.png b/logo.png\nindex 1..2 100644\nGIT binary patch\nliteral 10\nabcdef\n";
  const host = "diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n";
  assert.deepEqual(filesChangedByPerson(ours, host), []);
});

// A host whose pull requests are scripted per number.
const outcomes = new Map();
registerSourceControlAdapter({
  type: "TEST_HOST",
  configSchema: { safeParse: () => ({ success: true }) },
  pullRequestOutcome: async (_target, number) => outcomes.get(number),
});

const stubDatabase = (t, executions, closed = []) => {
  const saved = { artifacts: [], events: [], retyped: [] };
  const real = { execution: prisma.execution, executionEvent: prisma.executionEvent, executionFeedback: prisma.executionFeedback, $transaction: prisma.$transaction };
  // Outcomes recorded as CLOSED, checked for a pull request opened again (row 107).
  prisma.executionEvent = { findMany: async () => closed };
  // No round has answers waiting to be posted; followUps.test.js covers them.
  prisma.executionFeedback = { findMany: async () => [] };
  const tx = {
    artifact: { create: async ({ data }) => saved.artifacts.push(data) },
    executionEvent: {
      findFirst: async () => ({ sequence: 4 }),
      create: async ({ data }) => saved.events.push(data),
      updateMany: async ({ where, data }) => (saved.retyped.push([where.id, data.type]), { count: 1 }),
    },
  };
  // The follow-up query (it filters on feedback) finds nothing here; followUps.test.js covers it.
  prisma.execution = { findMany: async (args) => (args.where.feedback ? [] : executions) };
  prisma.$transaction = async (fn) => fn(tx);
  t.after(() => Object.assign(prisma, real));
  return saved;
};

const execution = (id, number, followUpRounds = 0) => {
  const diffPath = path.join(artifactRoot, `${id}.diff`);
  fs.writeFileSync(diffPath, published);
  return {
    id,
    correlationId: `corr-${id}`,
    repository: { id: "r", provider: "TEST_HOST", owner: "acme", name: "widgets", connectionId: null },
    artifacts: [
      { type: "PULL_REQUEST", metadata: { number, html_url: `https://host/pr/${number}` } },
      { type: "DIFF", storagePath: diffPath },
    ],
    _count: { followUps: followUpRounds },
  };
};

test("after follow-up commits the merged PR is recorded, but not compared with one round's diff", async (t) => {
  outcomes.set(6, { state: "MERGED", closedAt: new Date("2026-11-22T10:00:00Z"), diff: rendered });
  const saved = stubDatabase(t, [execution("e6", 6, 1)]);
  await recordPullRequestOutcomes();
  const [{ payload }] = saved.events;
  assert.equal(payload.state, "MERGED");
  assert.equal(payload.mergedAsWritten, null);
  assert.equal(payload.followUpRounds, 1);
});

test("a merged pull request records whether it was merged as written, and keeps the merged diff", async (t) => {
  outcomes.set(1, { state: "MERGED", closedAt: new Date("2026-11-20T10:00:00Z"), diff: rendered });
  outcomes.set(2, { state: "MERGED", closedAt: new Date("2026-11-21T10:00:00Z"), diff: rendered.replace("a + b", "b + a") });
  const saved = stubDatabase(t, [execution("e1", 1), execution("e2", 2)]);
  await recordPullRequestOutcomes();
  assert.deepEqual(saved.events.map((event) => [event.executionId, event.type, event.sequence, event.payload.mergedAsWritten]), [
    ["e1", "PULL_REQUEST_OUTCOME", 5, true],
    ["e2", "PULL_REQUEST_OUTCOME", 5, false],
  ]);
  assert.deepEqual(saved.events[1].payload.filesChangedByPerson, ["src/math.js"]);
  assert.equal(saved.artifacts.length, 2);
  assert.equal(saved.artifacts[1].type, "MERGED_DIFF");
  assert.equal(fs.readFileSync(saved.artifacts[1].storagePath, "utf8"), outcomes.get(2).diff);
});

test("an open pull request records nothing; a closed one records that it was not merged", async (t) => {
  outcomes.set(3, { state: "OPEN" });
  outcomes.set(4, { state: "CLOSED", closedAt: new Date("2026-11-21T10:00:00Z") });
  const saved = stubDatabase(t, [execution("e3", 3), execution("e4", 4)]);
  await recordPullRequestOutcomes();
  assert.equal(saved.events.length, 1);
  assert.equal(saved.events[0].executionId, "e4");
  assert.equal(saved.events[0].payload.state, "CLOSED");
  assert.equal(saved.events[0].payload.mergedAsWritten, false);
  assert.equal(saved.artifacts.length, 0);
});

test("a merged pull request whose diff the host cannot give is recorded as merged, as written unknown", async (t) => {
  outcomes.set(5, { state: "MERGED", closedAt: new Date("2026-11-20T10:00:00Z") });
  const saved = stubDatabase(t, [execution("e5", 5)]);
  await recordPullRequestOutcomes();
  assert.equal(saved.events[0].payload.mergedAsWritten, null);
  assert.equal(saved.artifacts.length, 0);
});

test("one pull request that cannot be read does not stop the others", async (t) => {
  outcomes.set(6, undefined); // the adapter returns nothing usable: reading .state throws
  outcomes.set(7, { state: "CLOSED", closedAt: new Date() });
  const saved = stubDatabase(t, [execution("e6", 6), execution("e7", 7)]);
  t.mock.method(console, "error", () => {});
  await recordPullRequestOutcomes();
  assert.deepEqual(saved.events.map((event) => event.executionId), ["e7"]);
});

test("GitHub reports open, closed and merged pull requests, and a merge too large to diff", async (t) => {
  t.mock.method(axios, "post", async () => ({ data: { token: "t" } }));
  const replies = [];
  t.mock.method(axios, "get", async (_url, options) => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (options.headers.Accept === "application/vnd.github.diff") assert.equal(options.responseType, "text");
    return { data: reply };
  });
  replies.push({ state: "open", merged_at: null, closed_at: null });
  assert.deepEqual(await getPullRequestOutcome("i", "acme", "widgets", 1), { state: "OPEN" });
  // A conflict is reported with the branch head it was found on; "not worked out yet" (null) is no conflict.
  replies.push({ state: "open", merged_at: null, closed_at: null, mergeable: false, head: { sha: "h1" }, base: { ref: "main" } });
  assert.deepEqual(await getPullRequestOutcome("i", "acme", "widgets", 1), { state: "OPEN", conflict: { head: "h1", base: "main" } });
  replies.push({ state: "open", merged_at: null, closed_at: null, mergeable: null, head: { sha: "h1" }, base: { ref: "main" } });
  assert.deepEqual(await getPullRequestOutcome("i", "acme", "widgets", 1), { state: "OPEN" });
  replies.push({ state: "closed", merged_at: null, closed_at: "2026-11-21T10:00:00Z" });
  assert.deepEqual(await getPullRequestOutcome("i", "acme", "widgets", 1), { state: "CLOSED", closedAt: new Date("2026-11-21T10:00:00Z") });
  replies.push({ state: "closed", merged_at: "2026-11-21T11:00:00Z", closed_at: "2026-11-21T11:00:00Z" }, "diff text");
  assert.deepEqual(await getPullRequestOutcome("i", "acme", "widgets", 1), { state: "MERGED", closedAt: new Date("2026-11-21T11:00:00Z"), diff: "diff text" });
  const tooLarge = Object.assign(new Error("Not Acceptable"), { isAxiosError: true, response: { status: 406 } });
  replies.push({ state: "closed", merged_at: "2026-11-21T11:00:00Z", closed_at: null }, tooLarge);
  assert.deepEqual(await getPullRequestOutcome("i", "acme", "widgets", 1), { state: "MERGED", closedAt: new Date("2026-11-21T11:00:00Z") });
});

// Row 107: dynamic-csv #41 was closed only to keep main clean, then reopened and merged, and still read CLOSED.
test("a pull request closed and then opened again, or reopened and merged, is read again: its CLOSED outcome is set aside", async (t) => {
  outcomes.set(8, { state: "OPEN" });
  outcomes.set(9, { state: "CLOSED", closedAt: new Date() });
  outcomes.set(10, { state: "MERGED", closedAt: new Date(), diff: rendered });
  const closedOutcome = (id, executionId, number) => ({
    id,
    executionId,
    payload: { pullRequest: number, state: "CLOSED" },
    execution: { correlationId: `corr-${executionId}`, repository: execution(executionId, number).repository },
  });
  const saved = stubDatabase(t, [], [closedOutcome("o8", "e8", 8), closedOutcome("o9", "e9", 9), closedOutcome("o10", "e10", 10)]);
  await recordPullRequestOutcomes();
  assert.deepEqual(saved.retyped, [["o8", "PULL_REQUEST_OUTCOME_REOPENED"], ["o10", "PULL_REQUEST_OUTCOME_REOPENED"]], "not the PR still closed");
  assert.deepEqual(saved.events.map((event) => [event.executionId, event.type, event.payload.pullRequest]), [
    ["e8", "PULL_REQUEST_REOPENED", 8],
    ["e10", "PULL_REQUEST_REOPENED", 10],
  ]);
});

// A tracker a merge closes, whose issue's state is scripted per id.
registerTrackerAdapter({
  type: "TEST_TRACKER",
  externalSystem: "TEST_TRACKER",
  closing: {
    line: (id) => `Closes ${id}`,
    isClosed: async (_config, id) => {
      if (id === "unreadable") throw new Error("403");
      return id === "closed";
    },
  },
});

test("a merge records whether the issue was closed, and is still recorded when that cannot be read", async (t) => {
  const real = prisma.integrationConnection;
  prisma.integrationConnection = { findFirst: async () => ({ encryptedConfig: sealIntegrationConfig({}) }) };
  t.after(() => (prisma.integrationConnection = real));
  const ids = ["closed", "open", "unreadable"];
  const executions = ids.map((id, index) => {
    outcomes.set(20 + index, { state: "MERGED", closedAt: new Date("2026-11-23T10:00:00Z"), diff: rendered });
    return { ...execution(id, 20 + index), projectId: "p", workItem: { externalSystem: "TEST_TRACKER", externalId: id } };
  });
  const saved = stubDatabase(t, executions);
  await recordPullRequestOutcomes();
  assert.deepEqual(saved.events.map((event) => [event.executionId, event.type, event.sequence]), [
    ["closed", "PULL_REQUEST_OUTCOME", 5],
    ["closed", "TICKET_CLOSED", 6],
    ["open", "PULL_REQUEST_OUTCOME", 5],
    ["open", "TICKET_STILL_OPEN", 6],
    ["unreadable", "PULL_REQUEST_OUTCOME", 5],
  ]);
});

test("a merge seconds old waits for the next check, so the host has closed its issue by then", async (t) => {
  outcomes.set(30, { state: "MERGED", closedAt: new Date(), diff: rendered });
  outcomes.set(31, { state: "MERGED", closedAt: new Date(), diff: rendered });
  const saved = stubDatabase(t, [
    { ...execution("fresh", 30), projectId: "p", workItem: { externalSystem: "TEST_TRACKER", externalId: "closed" } },
    // A ticket no merge closes has nothing to wait for.
    { ...execution("card", 31), projectId: "p", workItem: { externalSystem: "TRELLO", externalId: "card" } },
  ]);
  const real = prisma.integrationConnection;
  prisma.integrationConnection = { findFirst: async () => null };
  t.after(() => (prisma.integrationConnection = real));
  await recordPullRequestOutcomes();
  assert.deepEqual(saved.events.map((event) => event.executionId), ["card"]);
});
