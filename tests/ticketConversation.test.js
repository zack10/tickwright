const assert = require("node:assert/strict");
const test = require("node:test");

const {
  AGENT_SIGNATURE,
  formatPlanComment,
  formatPublishComment,
  isAgentComment,
  isApprover,
  replyAction,
  signed,
} = require("../dist/services/ticketConversation");
const { toComments } = require("../dist/integrations/trelloAdapter");
const { handleTicketReplies } = require("../dist/services/ticketConversation");

const reply = (text, author = "zack") => ({ id: "c1", authorId: `id-${author}`, authorName: author, text, createdAt: new Date() });
const approvers = ["@Zack"];

test("only an approver's /approve approves", () => {
  assert.deepEqual(replyAction(reply("/approve"), approvers, "PLAN"), { kind: "approve", note: undefined });
  assert.deepEqual(replyAction(reply("/APPROVE keep the log line"), approvers, "PUBLISH"), { kind: "approve", note: "keep the log line" });
  assert.deepEqual(replyAction(reply("/reject"), approvers, "PLAN"), { kind: "reject", reason: undefined });
  assert.equal(replyAction(reply("/approve", "mallory"), approvers, "PLAN").kind, "unauthorized");
  assert.equal(replyAction(reply("looks good, approve"), approvers, "PLAN").kind, "revise", "free text never approves");
  assert.equal(replyAction(reply("/approved"), approvers, "PLAN").kind, "hint", "a command is a whole word; a near miss gets a hint");
});

test("an ordinary comment from a non-approver is ignored, while approver feedback revises the plan", () => {
  assert.deepEqual(replyAction(reply("I see this too", "mallory"), approvers, "PLAN"), { kind: "ignore" });
  assert.deepEqual(replyAction(reply("please handle the edge case"), approvers, "PLAN"), {
    kind: "revise",
    feedback: "please handle the edge case",
  });
});

test("a non-approver's decision commands stay unauthorized", () => {
  assert.deepEqual(replyAction(reply("/approve", "mallory"), approvers, "PLAN"), { kind: "unauthorized" });
  assert.deepEqual(replyAction(reply("/reject", "mallory"), approvers, "PLAN"), { kind: "unauthorized" });
});

test("ordinary non-approver comments get no reply, but unauthorized commands are answered without deciding", async (t) => {
  const prisma = require("../dist/db").default;
  const real = { execution: prisma.execution, inboxReceipt: prisma.inboxReceipt };
  const approval = { type: "PLAN", snapshotHash: "snapshot", requestedAt: new Date(0) };
  const execution = { id: "execution", parentExecutionId: null, workItem: { externalId: "ticket" }, plans: [], approvals: [approval] };
  const comments = [reply("I see this too", "mallory"), reply("/approve", "mallory"), reply("/reject", "mallory")].map((comment, index) => ({ ...comment, id: `comment-${index}`, createdAt: new Date(index + 1) }));
  const replies = [];
  const receipts = new Set();
  prisma.execution = { findMany: async () => [execution] };
  prisma.inboxReceipt = {
    findUnique: async ({ where }) => (receipts.has(where.messageId) ? { messageId: where.messageId } : null),
    create: async ({ data }) => receipts.add(data.messageId),
  };
  t.after(() => Object.assign(prisma, real));
  const adapter = {
    externalSystem: "TEST",
    fetchComments: async () => comments,
    comment: async (_config, _ticket, text) => replies.push(text),
  };

  await handleTicketReplies(adapter, { repositoryId: "repository", approvers: ["zack"] });

  assert.deepEqual(replies, [
    "@mallory, only this project's approvers can decide here, so this reply was not acted on.\n\n— Tickwright",
    "@mallory, only this project's approvers can decide here, so this reply was not acted on.\n\n— Tickwright",
  ]);
  assert.equal(execution.approvals[0], approval, "unauthorized commands leave the pending approval unchanged");
});

test("a rejection with feedback revises a plan or a change, a first change too; a bare one stops", () => {
  assert.deepEqual(replyAction(reply("/reject handle the header too"), approvers, "PLAN"), { kind: "revise", feedback: "handle the header too" });
  assert.deepEqual(replyAction(reply("/reject the test must fail without the fix"), approvers, "PUBLISH"), {
    kind: "revise",
    feedback: "the test must fail without the fix",
  });
  assert.deepEqual(replyAction(reply("/reject"), approvers, "PUBLISH"), { kind: "reject", reason: undefined });
  assert.match(formatPublishComment(["a"], "", true), /`\/reject <what should change>` and a new round makes the change again/);
  // Row 79: a first change is sent back to planning with the feedback.
  assert.match(formatPublishComment(["a"], ""), /`\/reject <what should change>` and I'll revise the plan with your feedback and make the change again, or `\/reject` alone to stop/);
});

test("on a plan other text is feedback; on a change it gets a hint", () => {
  assert.deepEqual(replyAction(reply("No, wait until Tuesday 02:00"), approvers, "PLAN"), {
    kind: "revise",
    feedback: "No, wait until Tuesday 02:00",
  });
  assert.equal(replyAction(reply("hmm"), approvers, "PUBLISH").kind, "hint");
  assert.equal(replyAction(reply("/aprove"), approvers, "PLAN").kind, "hint", "a mistyped command does not cost a revision");
  assert.equal(replyAction(reply("/api/users should return 404"), approvers, "PLAN").kind, "revise", "a path is feedback");
});

test("the agent's own comments and empty ones are never replies", () => {
  // Locally the agent posts with the person's token, so the author is an approver.
  assert.equal(replyAction(reply(signed("/approve")), approvers, "PLAN").kind, "ignore");
  assert.equal(replyAction(reply("   "), approvers, "PLAN").kind, "ignore");
  assert.ok(isAgentComment(`plan\n\n${AGENT_SIGNATURE}\n`));
  assert.ok(!isAgentComment(`About "${AGENT_SIGNATURE}" above: wait until Tuesday`), "only a signature at the end counts");
});

test("comments are signed Tickwright, and ones signed with the earlier name are still the agent's own", () => {
  assert.match(signed("plan"), /— Tickwright$/);
  assert.ok(isAgentComment("Plan approved.\n\n— Agent Orchestrator"));
  assert.equal(replyAction(reply("/approve\n\n— Agent Orchestrator"), approvers, "PLAN").kind, "ignore");
});

test("approvers match by tracker id or name, without @ and case", () => {
  assert.ok(isApprover({ authorId: "5f1", authorName: "someone" }, ["5F1"]));
  assert.ok(isApprover({ authorId: "x", authorName: "Zack" }, ["@zack"]));
  assert.ok(!isApprover({ authorId: "x", authorName: "zackary" }, ["zack"]));
});

test("the plan comment shows the reading, the doubts and how to answer", () => {
  const text = formatPlanComment(
    {
      summary: "Skip missed nights.",
      expectedBehaviour: ["back Monday 09:00 -> next run Tuesday 02:00"],
      questions: ["if you meant one catch-up run: Monday 09:00"],
      filesToEdit: ["schedule/schedule.go"],
      risk: "low",
      testStrategy: ["go test ./...", "new test for missed runs"],
    },
    2,
  );
  assert.match(text, /\*\*Plan \(version 2\):\*\* Skip missed nights\./);
  assert.match(text, /- back Monday 09:00 -> next run Tuesday 02:00/);
  assert.match(text, /not sure[\s\S]*- if you meant one catch-up run/);
  assert.match(text, /How I'll check it:\*\*\n- go test \.\/\.\.\.\n- new test for missed runs/);
  assert.match(text, /`\/approve`[\s\S]*`\/reject` to stop[\s\S]*`\/reject <what should change>`[\s\S]*revise the plan/);
  assert.doesNotMatch(formatPlanComment({ summary: "s", expectedBehaviour: [], questions: [], filesToEdit: [], risk: "low", testStrategy: [] }, 1), /not sure|version/);
  const bare = { summary: "s", expectedBehaviour: [], questions: [], filesToEdit: [], risk: "low", testStrategy: [] };
  assert.doesNotMatch(formatPlanComment(bare, 1, "checks"), /Unverified|No checks/);
  assert.match(formatPlanComment(bare, 1, "none"), /\*\*Unverified:\*\*[^\n]*nothing will test the change[\s\S]*`\/approve`/);
  const testedBy = [{ file: "a", answer: "tests", tests: ["t/a", "t/b"] }, { file: "b", answer: "not said", tests: [] }, { file: "c", answer: "no test", tests: [] }, { file: "README", answer: "nothing to test", tests: [] }];
  assert.match(formatPlanComment({ ...bare, testedBy }, 1, "checks", { testFiles: 2, untested: ["c"] }), /\*\*Existing tests of the code I'll change:\*\*\n- a: t\/a, t\/b\n- b: I could not tell\n\n[\s\S]*No existing test reaches this file[^\n]*:\*\* c\./);
  assert.match(formatPlanComment(bare, 1, "discovery"), /No checks are set for this repository yet/);
  assert.match(formatPlanComment(bare, 1, "checks", { testFiles: 0, untested: [] }), /\*\*No tests:\*\*[\s\S]*`\/approve`/);
  assert.doesNotMatch(formatPlanComment(bare, 1, "none", { testFiles: 0, untested: [] }), /No tests/, "Unverified already says it");
  assert.match(formatPlanComment(bare, 1, "checks", undefined, "feature"), /\*\*Plan:\*\* s\n\n\*\*Task type:\*\* feature \(from the ticket's label\)\n\n/, "the type comes right under the summary");
  assert.doesNotMatch(formatPlanComment(bare, 1, "checks", undefined, null), /Task type/, "no label and no proposal, no line");
  assert.match(formatPlanComment({ ...bare, taskType: "bug fix", taskTypeReason: "Wrong text." }, 2, "checks", undefined, null, "feature"), /\*\*Task type:\*\* bug fix, was feature \(Wrong text\.\)/);
  assert.match(formatPlanComment({ ...bare, taskType: "refactor", taskTypeReason: "Moves code." }, 1, "checks", undefined, null), /\*\*Task type:\*\* refactor \(Moves code\.\)/, "a proposed type is there to be corrected");
  assert.match(formatPublishComment(["a.go"], "Checks passed: test."), /Changed:\*\* a\.go[\s\S]*Checks passed[\s\S]*draft pull request/);
});

test("Trello comment actions become comments, oldest first", () => {
  const comments = toComments([
    { id: "2", date: "2026-11-01T10:05:00.000Z", idMemberCreator: "m1", memberCreator: { username: "zack" }, data: { text: "/approve" } },
    { id: "1", date: "2026-11-01T10:00:00.000Z", idMemberCreator: "m2", data: {} },
  ]);
  assert.deepEqual(comments.map((comment) => comment.id), ["1", "2"]);
  assert.equal(comments[0].authorName, "m2", "falls back to the member id");
  assert.equal(comments[0].text, "");
  assert.equal(comments[1].authorName, "zack");
});

// Row 100: on a ticket whose newest run failed or was blocked, only an approver's /retry starts anything.
test("on a failed ticket only an approver's /retry acts; other replies are left alone", () => {
  const { retryAction } = require("../dist/services/ticketConversation");
  assert.equal(retryAction(reply("/retry"), ["zack"]), "retry");
  assert.equal(retryAction(reply("/Retry please"), ["@zack"]), "retry");
  assert.equal(retryAction(reply("/retry", "eve"), ["zack"]), "unauthorized");
  assert.equal(retryAction(reply("why did it fail?"), ["zack"]), "ignore");
  assert.equal(retryAction(reply("/retrying later"), ["zack"]), "ignore");
  assert.equal(retryAction(reply("/approve"), ["zack"]), "ignore");
  assert.equal(retryAction(reply(signed("/retry")), ["zack"]), "ignore");
});

test("a /retry after a ticket's run failed plans it again once; earlier replies and a ticket in progress start nothing", async (t) => {
  const prisma = require("../dist/db").default;
  const { handleRetryReplies } = require("../dist/services/ticketConversation");
  const real = { workItem: prisma.workItem, inboxReceipt: prisma.inboxReceipt, $transaction: prisma.$transaction };
  t.after(() => Object.assign(prisma, real));
  const failedAt = new Date("2026-12-01T10:00:00Z");
  const at = (minutes) => new Date(failedAt.getTime() + minutes * 60_000);
  const runs = { stuck: { id: "f", status: "FAILED", completedAt: failedAt }, busy: { id: "b", status: "RUNNING", completedAt: null } };
  prisma.workItem = { findMany: async () => Object.entries(runs).map(([externalId, run]) => ({ externalId, executions: [run] })) };
  const receipts = new Set();
  prisma.inboxReceipt = { findUnique: async ({ where }) => receipts.has(where.messageId) || null, create: async ({ data }) => receipts.add(data.messageId) };
  const retried = [];
  prisma.$transaction = async () => (retried.push("f"), { id: "new" });
  const said = [];
  const comments = [
    { ...reply("/retry"), id: "old", createdAt: at(-5) },
    { ...reply("/retry", "eve"), id: "eve", createdAt: at(1) },
    { ...reply("/retry"), id: "go", createdAt: at(2) },
  ];
  const adapter = { externalSystem: "TRELLO", fetchComments: async (_c, id) => (id === "stuck" ? comments : [{ ...reply("/retry"), id: "x", createdAt: at(3) }]), comment: async (_c, id, text) => said.push([id, text]) };

  await handleRetryReplies(adapter, { approvers: ["zack"] }, ["stuck", "busy"]);
  assert.equal(retried.length, 1);
  assert.deepEqual(said.map(([id, text]) => [id, text.split("\n")[0]]), [
    ["stuck", "@eve, only this project's approvers can start this ticket again, so this reply was not acted on."],
    ["stuck", "Starting again: I'll post a new plan for you to approve."],
  ]);
  await handleRetryReplies(adapter, { approvers: ["zack"] }, ["stuck", "busy"]);
  assert.equal(retried.length, 1, "the next poll reads the same /retry once");
  await handleRetryReplies(adapter, {}, ["stuck"]);
  assert.equal(retried.length, 1, "without approvers nothing is read");
});

test("the plan comment shows each dependency line it would change", () => {
  const change = (line, text, after, why = "") => ({ file: "deps", line, text, after, why });
  const plan = { summary: "s", expectedBehaviour: ["e"], questions: [], filesToEdit: [], risk: "low", testStrategy: [], requirements: [], testsToChange: [], testedBy: [], taskType: null, taskTypeReason: "" };
  const text = formatPlanComment({ ...plan, dependencyChanges: [change(2, "  a 1", "  a 2", "Fixes the leak."), change(3, "b 1", "b 1\nc 1"), change(4, "d 1", "")] }, 1);
  assert.match(text, /\*\*Dependency lines this changes[^\n]*\n- deps line 2: `a 1` → `a 2`: Fixes the leak\.\n- deps line 3: `b 1` → `b 1` and `c 1`\n- deps line 4: `d 1` → removed/);
  assert.doesNotMatch(formatPlanComment({ ...plan, dependencyChanges: [] }, 1), /Dependency lines/);
});
