// All data here is made up: the repository is public, and real runs hold other projects' tickets and code.
import { readFileSync, readdirSync } from "node:fs";
import { all, createLowlight } from "lowlight";
import { describe, expect, it } from "vitest";
import { decisionOf, refusal } from "../../relay";
import { colour, languageOf } from "./highlight";
import { answersState, buildLabels, buildSteps, byTicket, callOutcome, canRetry, callsSummary, criteriaOf, describeCall, editLines, exampleOf, joinFeedback, layOut, MAX_ATTEMPTS, outcomeInfo, parseDiff, pendingApproval, planParts, planRequests, pullRequestUrl, readLines, reviewOf, riskTone, RunEvent, RunRow, runStatus, shortBuild, statusInfo, summaryMark, summaryOpen, taskHelp, taskOf, taskTone, ToolCall, verdictOf, withoutSharedIndent } from "./model";

const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
const event = (sequence: number, type: string, payload: Record<string, unknown> = {}): RunEvent => ({ sequence, type, payload, createdAt: at(sequence) });
const call = (over: Partial<ToolCall>): ToolCall => ({ id: "c", attemptId: "one", name: "run_command", status: "COMPLETED", input: {}, output: "", truncated: false, createdAt: at(0), ...over });

describe("a run's events", () => {
  // GRAPH_RECORDED_TESTS_UNPROVEN was shown as its code name (2026-12-26).
  it("every event the server writes has words, not its code name", () => {
    const src = new URL("../../../src/services/", import.meta.url);
    const code = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts")).map((file) => readFileSync(new URL(file.replaceAll("\\", "/"), src), "utf8")).join("\n");
    const types = new Set([...code.matchAll(/\b(?:graphEvent|appendEvent|event)\(\s*[^;"]*?(?:"([A-Z]+(?:_[A-Z]+)+)"(?: : "([A-Z_]+)")?)/g)].flatMap(([, one, other]) => (other ? [one, other] : [one])));
    for (const type of ["GRAPH_RECORDED_TESTS_UNPROVEN", "TICKET_EDITED_DURING_CHANGE", "PLAN_WRITTEN"]) expect(types).toContain(type);
    const unnamed = [...types].filter((type) => buildSteps({ events: [event(1, type)], plans: [], status: "RUNNING" }, []).some((group) => group.steps.some((step) => step.label === type)));
    expect(unnamed).toEqual([]);
  });
});

describe("the relay", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  it("passes only the reads the page makes", () => {
    for (const url of ["/api/executions/tickets", "/api/repositories", `/api/executions/tickets?page=2&size=20&group=waiting&repositoryId=${id}`, `/api/executions?workItemId=${id}`, `/api/executions/${id}`, `/api/executions/${id}/tool-calls`, `/api/executions/${id}/diff`, "/health"])
      expect(refusal("GET", url, "localhost:5180")).toBeNull();
    for (const url of ["/health/", "/healthz", "/health?x=1", "/api/integrations", "/api/agents", `/api/repositories/${id}`, `/api/executions/${id}/cancel`, "/api/executions?x=1", "/api/executions", "/api/executions/tickets?size=1000", "/api/executions/tickets?group=all", "/api/executions/tickets?page=1&x=1", `/api/executions/${id}/../agents`, "/api/executions/%2e%2e"])
      expect(refusal("GET", url, "localhost:5180")?.status).toBe(404);
  });
  it("passes the Cost tab's one summary read with plain filters, and the stored prices read, and no other LLM path", () => {
    for (const url of [
      "/api/llm/prices",
      "/api/llm/usage/summary",
      "/api/llm/usage/summary?from=2026-11-12T00:00:00Z&to=2026-12-12T00:00:00Z",
      `/api/llm/usage/summary?repositoryId=${id}&model=gpt-5.6-luna&outcome=merged_as_written`,
    ])
      expect(refusal("GET", url, "localhost:5180")).toBeNull();
    for (const url of [
      "/api/llm/usage",
      "/api/llm/usage/today",
      "/api/llm/models",
      "/api/llm/providers",
      "/api/llm/discover",
      "/api/llm/usage/summary/",
      "/api/llm/usage/summary?x=1",
      "/api/llm/usage/summary?model=a%2Fb",
      "/api/llm/usage/summary?model=",
      `/api/llm/usage/summary?model=${"a".repeat(201)}`,
      `/api/llm/usage/summary?${Array(10).fill("from=1").join("&")}`,
    ])
      expect(refusal("GET", url, "localhost:5180")?.status).toBe(404);
  });
  it("refuses every write to a run except deciding an approval and retrying it", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", undefined])
      expect(refusal(method, "/api/executions", "127.0.0.1:5180")?.status).toBe(405);
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(refusal(method, `/api/executions/${id}/approvals/plan`, "localhost:5180", "http://localhost:5180", "application/json")?.status).toBe(405);
    for (const url of [`/api/executions/${id}/retry`, `/api/executions/${id}/retry/x`]) expect(refusal("POST", url, "localhost:5180", "http://localhost:5180", "application/json")?.status).toBe(url.endsWith("retry") ? undefined : 405);
    for (const url of [`/api/executions/${id}/cancel`, `/api/executions/${id}/approvals/other`, `/api/executions/${id}/approvals/plan/x`, "/api/integrations"])
      expect(refusal("POST", url, "localhost:5180", "http://localhost:5180", "application/json")?.status).toBe(405);
  });
  it("passes a decision only from this page, as JSON", () => {
    for (const type of ["plan", "publish"]) expect(refusal("POST", `/api/executions/${id}/approvals/${type}`, "localhost:5180", "http://localhost:5180", "application/json; charset=utf-8")).toBeNull();
    const url = `/api/executions/${id}/approvals/plan`;
    // A page on another site, a form post, and a request that names no origin at all.
    for (const origin of ["http://evil.example", "http://localhost:5181", "https://localhost:5180", "null", undefined])
      expect(refusal("POST", url, "localhost:5180", origin, "application/json")?.status).toBe(403);
    for (const type of ["text/plain", "application/x-www-form-urlencoded", undefined]) expect(refusal("POST", url, "localhost:5180", "http://localhost:5180", type)?.status).toBe(415);
    expect(refusal("POST", url, "evil.example", "http://evil.example", "application/json")?.status).toBe(403);
  });
  it("sends on only the four fields of a decision", () => {
    const hash = "a".repeat(64);
    expect(decisionOf(JSON.stringify({ approved: false, snapshotHash: hash, comment: "no", revise: true, extra: 1 }))).toBeNull();
    expect(decisionOf(JSON.stringify({ approved: true, snapshotHash: hash }))).toEqual({ approved: true, snapshotHash: hash, comment: undefined, revise: undefined });
    expect(decisionOf(JSON.stringify({ approved: false, snapshotHash: hash, comment: "x".repeat(2001) }))).toBeNull();
    for (const bad of ["not json", "[]", "null", JSON.stringify({ approved: "yes", snapshotHash: hash }), JSON.stringify({ approved: true, snapshotHash: "abc" }), JSON.stringify({ approved: true, snapshotHash: hash, revise: "x" })])
      expect(decisionOf(bad)).toBeNull();
  });
  it("refuses another name for this machine", () => {
    for (const host of ["evil.example", "localhost.evil.example:5180", undefined]) expect(refusal("GET", "/api/executions/tickets", host)?.status).toBe(403);
  });
});

describe("the one version shown for the product", () => {
  it("is the backend's build, or its release when the build is unknown", () => {
    expect(buildLabels({ version: "0.2.0", build: "v0.2.0-171-g10597ee" }, "v0.2.0-171-g10597ee")).toEqual({ label: "v0.2.0-171-g10597ee", short: "v0.2.0+171", differ: false });
    expect(buildLabels({ version: "0.2.0", build: "unknown" }, "unknown").label).toBe("v0.2.0");
    expect(buildLabels(undefined, "x").label).toBeNull();
  });
  it("is shortened to the release and the number of changes after it, and left alone when it has neither", () => {
    expect(shortBuild("v0.2.0-168-g05b70d4")).toBe("v0.2.0+168");
    expect(shortBuild("v0.2.0-168-g05b70d4-dirty")).toBe("v0.2.0+168-dirty");
    expect(shortBuild("v0.3.0")).toBe("v0.3.0");
    expect(shortBuild("05b70d4")).toBe("05b70d4");
  });
  it("warns only when the backend and the page are both known and are not the same build", () => {
    expect(buildLabels({ version: "0.2.0", build: "v0.2.0-171-g10597ee" }, "v0.2.0-176-gabc1234").differ).toBe(true);
    expect(buildLabels({ version: "0.2.0", build: "unknown" }, "v0.2.0-176-gabc1234").differ).toBe(false);
    expect(buildLabels({ version: "0.2.0", build: "v0.2.0-171-g10597ee" }, "unknown").differ).toBe(false);
  });
});

describe("a run's steps", () => {
  const plans = [{ version: 1, snapshotHash: "plan-hash", summary: "Do it", acceptanceCriteria: ["works"], tasks: [{ attempts: [{ id: "one", error: "the test check failed" }, { id: "two", error: null }] }] }];
  const events = [
    event(1, "EXECUTION_CREATED"),
    event(2, "PLAN_WRITTEN", { version: 1 }),
    event(3, "GRAPH_CONTEXT_LOADED"),
    event(4, "GRAPH_ATTEMPT_STARTED", { attemptId: "one", attemptNumber: 1 }),
    event(5, "GRAPH_AGENT_STEP"),
    event(6, "GRAPH_AGENT_FINISHED", { attemptNumber: 1 }),
    event(7, "GRAPH_VERIFICATION_FAILED"),
    event(8, "GRAPH_ATTEMPT_STARTED", { attemptId: "two", attemptNumber: 2 }),
    event(9, "SOMETHING_NEW", { reason: "later" }),
  ];
  const calls = [call({ id: "a", createdAt: at(5) }), call({ id: "review", createdAt: at(7) }), call({ id: "b", attemptId: "two", createdAt: at(9) })];
  const groups = buildSteps({ events, plans, status: "RUNNING" }, calls);

  it("groups the plan, the setup and each attempt", () => {
    expect(groups.map((group) => group.name)).toEqual(["Plan", "Setup", "Run, attempt 1", "Run, attempt 2"]);
  });
  it("names a rejected plan in words, as it does a rejected change", () => {
    const [rejected] = buildSteps({ events: [event(1, "PLAN_REJECTED"), event(2, "PUBLISH_REJECTED")], plans, status: "CANCELED" }, []).flatMap((group) => group.steps);
    expect(rejected.label).toBe("Plan rejected");
    expect(rejected.tone).toBe("danger");
  });
  it("gives the agent only the calls it made before finishing", () => {
    expect(groups[2].steps[0].calls?.map((item) => item.id)).toEqual(["a"]);
    expect(groups[3].steps[0].calls?.map((item) => item.id)).toEqual(["b"]);
  });
  it("says what failed on a failed step", () => {
    const failed = groups[2].steps.find((step) => step.label === "Verify in a new container");
    expect(failed?.status).toBe("Failed");
    expect(failed?.facts).toContainEqual({ name: "what failed", value: "the test check failed" });
  });
  it("keeps two attempts numbered 1 apart, as after a rejected change", () => {
    const again = buildSteps(
      {
        plans,
        status: "COMPLETED",
        events: [
          event(1, "GRAPH_ATTEMPT_STARTED", { attemptId: "one", attemptNumber: 1 }),
          event(2, "GRAPH_AGENT_FINISHED", { attemptNumber: 1 }),
          event(3, "GRAPH_ATTEMPT_STARTED", { attemptId: "redo", attemptNumber: 1 }),
          event(5, "GRAPH_AGENT_FINISHED", { attemptNumber: 1 }),
        ],
      },
      [call({ id: "old", createdAt: at(1) }), call({ id: "new", attemptId: "redo", createdAt: at(4) })],
    );
    expect(again.map((group) => group.steps[0].calls?.map((item) => item.id))).toEqual([["old"], ["new"]]);
    expect(new Set(again.map((group) => group.id)).size).toBe(2);
  });
  it("puts the reviewer's calls under the review, and files a rejected change's new plan apart", () => {
    const rejected = buildSteps(
      {
        plans,
        status: "RUNNING",
        events: [
          event(1, "GRAPH_ATTEMPT_STARTED", { attemptId: "one", attemptNumber: 1 }),
          event(2, "GRAPH_AGENT_FINISHED", { attemptNumber: 1 }),
          event(4, "GRAPH_DIFF_REVIEW_PASSED"),
          event(5, "CHANGE_REVISION_REQUESTED"),
          event(6, "PLAN_APPROVED"),
          event(7, "GRAPH_TOOLCHAIN_RESOLVED"),
        ],
      },
      [call({ id: "read", name: "read_file", createdAt: at(3) })],
    );
    expect(rejected.map((group) => group.name)).toEqual(["Run, attempt 1", "Plan again", "Setup"]);
    expect(rejected[0].steps.find((step) => step.label === "Review the diff")?.calls?.map((item) => item.id)).toEqual(["read"]);
  });
  it("shows an event it does not know by its name, with its fields", () => {
    expect(groups[3].steps[1]).toMatchObject({ label: "SOMETHING_NEW", facts: [{ name: "reason", value: "later" }] });
  });
});

describe("the verdict beside a run", () => {
  const events = [
    event(1, "GRAPH_ATTEMPT_STARTED"),
    event(2, "GRAPH_VERIFICATION_FAILED"),
    event(3, "GRAPH_ATTEMPT_STARTED"),
    event(4, "GRAPH_VERIFICATION_PASSED"),
    event(5, "GRAPH_DIFF_REVIEW_FAILED", { issues: ["No case for an empty name"], suggestions: ["Rename"] }),
  ];
  it("is the latest attempt's, with the reviewer's objections", () => {
    expect(verdictOf(events)).toMatchObject({
      checks: [{ name: "Verification", passed: true }, { name: "Review", passed: false }],
      objections: ["No case for an empty name"],
      suggestions: ["Rename"],
    });
  });
  it("gives the approver's notes of the change on the table only", () => {
    const ready = event(6, "GRAPH_DIFF_ARTIFACT_CREATED", { approverNotes: ["New legal text in a.x"] });
    expect(verdictOf([...events, ready]).notes).toEqual(["New legal text in a.x"]);
    expect(verdictOf([...events, ready, event(7, "CHANGE_REVISION_REQUESTED")]).notes).toEqual([]);
    expect(verdictOf(events).notes).toEqual([]);
  });
  it("says what the change on the table does not meet", () => {
    const ready = event(6, "GRAPH_DIFF_ARTIFACT_CREATED", { unmet: ["a.x reads 1"] });
    expect(verdictOf([...events, ready]).unmet).toEqual(["a.x reads 1"]);
    expect(verdictOf(events).unmet).toEqual([]);
  });
  it("is an earlier attempt's when the budget ran out and that attempt's change is shown", () => {
    const run = [
      event(1, "GRAPH_ATTEMPT_STARTED", { attemptId: "a1" }),
      event(2, "GRAPH_VERIFICATION_PASSED"),
      event(3, "GRAPH_DIFF_REVIEW_FAILED", { issues: ["Loops for ever on zero"] }),
      event(4, "GRAPH_ATTEMPT_STARTED", { attemptId: "a2" }),
      event(5, "GRAPH_VERIFICATION_FAILED"),
      event(6, "GRAPH_ATTEMPT_STARTED", { attemptId: "a3" }),
      event(7, "GRAPH_DIFF_ARTIFACT_CREATED", { attemptId: "a1", unfinished: "The token budget ran out in attempt 3." }),
    ];
    expect(verdictOf(run)).toMatchObject({
      checks: [{ name: "Verification", passed: true }, { name: "Review", passed: false }],
      objections: ["Loops for ever on zero"],
      unfinished: "The token budget ran out in attempt 3.",
    });
    // Sent back: neither that change nor its objections are on the table any more, also once a new attempt starts.
    const again = [...run, event(8, "CHANGE_REVISION_REQUESTED")];
    expect(verdictOf(again)).toMatchObject({ checks: [], objections: [], unfinished: "" });
    expect(verdictOf([...again, event(9, "GRAPH_ATTEMPT_STARTED", { attemptId: "b1" })])).toMatchObject({ checks: [], objections: [], unfinished: "" });
  });
  it("shows nothing of a change that was rejected", () => {
    expect(verdictOf([...events, event(6, "CHANGE_REVISION_REQUESTED")]).checks).toEqual([]);
  });
});

describe("what a call is labelled", () => {
  it("reads a command's own verdict, since a failed test is still a completed call", () => {
    expect(callOutcome(call({ output: "$ make test\nFAILED (exit code 2)\nboom" }))?.label).toBe("Failed");
    expect(callOutcome(call({ name: "run_check", output: "test check: PASSED\nok" }))?.label).toBe("Passed");
    expect(callOutcome(call({ output: "$ sleep 999\nTIMED OUT after 120s" }))?.label).toBe("Timed out");
    expect(callOutcome(call({ output: "$ echo\nnothing to say" }))).toBeNull();
  });
  it("shows a refused call and makes no claim about a file read", () => {
    expect(callOutcome(call({ name: "edit_file", status: "DENIED" }))?.label).toBe("Refused");
    expect(callOutcome(call({ name: "read_file", output: "PASSED" }))).toBeNull();
  });
});

describe("the plan conversation", () => {
  const approval = (snapshotHash: string, status: string, comment: string | null, requestedAt: string) => ({ type: "PLAN", status, snapshotHash, actor: null, comment, requestedAt, decidedAt: null });
  const plan = (version: number, snapshotHash: string) => ({ version, snapshotHash, summary: "", acceptanceCriteria: [], tasks: [] });

  it("lists what a person asked for on each plan version, oldest first", () => {
    const run = {
      plans: [plan(1, "a"), plan(2, "b"), plan(3, "c")],
      approvals: [approval("b", "REJECTED", "second", "2026-01-02"), approval("a", "REJECTED", "first", "2026-01-01"), approval("c", "APPROVED", null, "2026-01-03")],
    };
    expect(planRequests(run)).toEqual([
      { version: 1, comment: "first" },
      { version: 2, comment: "second" },
    ]);
  });

  it("reads a plan's examples as lines, and keeps anything else whole", () => {
    expect(criteriaOf({ acceptanceCriteria: ["one", "two"] })).toEqual(["one", "two"]);
    expect(criteriaOf({ acceptanceCriteria: null })).toEqual([]);
    expect(criteriaOf({ acceptanceCriteria: "one block of text" })).toEqual(["one block of text"]);
  });

  it("sends each comment with the part and line it is about, then the free text", () => {
    const long = "x".repeat(100);
    const sent = joinFeedback(
      [
        { part: "example 3", line: "A short line", text: "Why this?" },
        { part: "file", line: long, text: "Too long" },
        { part: "the summary", line: "", text: "Wrong approach" },
      ],
      " And one more thing ",
    );
    expect(sent).toBe(`On example 3 "A short line": Why this?\n\nOn file "${"x".repeat(70)}…": Too long\n\nOn the summary: Wrong approach\n\nAnd one more thing`);
  });

  it("colours the risk the model wrote, and leaves an unknown word plain", () => {
    expect([riskTone("low"), riskTone("medium"), riskTone("high"), riskTone("unknown")]).toEqual(["ok", "warn", "danger", ""]);
  });

  it("explains the kind of task and who chose it, a label before the plan's proposal, and a plain change when neither did", () => {
    expect(taskHelp("refactor", "feature")).toMatch(/every result must stay.*Set by the ticket's label/);
    expect(taskHelp(null, "feature")).toMatch(/something new.*Proposed by this plan/);
    expect(taskHelp(null, null)).toMatch(/^A plain change/);
  });

  it("gives each kind of task its own chip colour, and a plain or unknown one the grey", () => {
    const kinds = ["bug fix", "feature", "refactor", "upgrade", "tests or docs"];
    expect(new Set(kinds.map(taskTone)).size).toBe(kinds.length);
    expect(kinds.map(taskTone)).not.toContain("muted");
    expect([taskTone("change"), taskTone("something new")]).toEqual(["muted", "muted"]);
  });

  it("says what the kind of task was when a plan changed it, and nothing when a label sets it", () => {
    const typed = (version: number, taskType: string | null) => ({ ...plan(version, "a"), tasks: [{ attempts: [], expectedOutput: { taskType } }] });
    expect(taskOf(null, typed(2, "bug fix"), typed(1, "feature"))).toEqual({ type: "bug fix", text: "bug fix, was feature" });
    expect(taskOf(null, typed(2, null), typed(1, "feature")).text).toBe("change, was feature");
    expect(taskOf(null, typed(2, "feature"), typed(1, "feature")).text).toBe("feature");
    expect(taskOf(null, typed(1, "feature")).text).toBe("feature");
    expect(taskOf("refactor", typed(2, "bug fix"), typed(1, "feature")).text).toBe("refactor");
  });

  it("keeps a plan's questions open until each has an answer, and has it written again for any but the recommended one", () => {
    const question = { question: "Q", options: [{ answer: "x", leadsTo: "" }, { answer: "y", leadsTo: "" }], recommended: 2 };
    const state = (...answers: Array<number | string | null>) => answersState([question, question], answers);
    expect(state(2, null)).toEqual({ open: 1, replans: false });
    expect(state(2, "  ")).toEqual({ open: 1, replans: false });
    expect(state(2, 2)).toEqual({ open: 0, replans: false });
    expect(state(2, 1)).toEqual({ open: 0, replans: true });
    expect(state(2, "my own words")).toEqual({ open: 0, replans: true });
    expect(answersState([], [])).toEqual({ open: 0, replans: false });
  });

  it("reads the parts of a plan from what it stored, and leaves out what is missing", () => {
    const stored = { ...plan(1, "a"), summary: "S", acceptanceCriteria: ["one"], tasks: [{ attempts: [], expectedOutput: { questions: ["q"], filesToEdit: ["a.txt"], testStrategy: ["run it"], risk: "low", taskType: "feature", taskTypeReason: "Adds a line." } }] };
    expect(planParts(stored)).toEqual({ summary: "S", questions: ["q"], decisions: [], answered: [], examples: ["one"], files: ["a.txt"], tests: ["run it"], testedBy: [], testsToChange: [], dependencyChanges: [], taskType: "feature", taskTypeReason: "Adds a line.", risk: "low", requirements: [] });
    const changing = { ...plan(1, "a"), tasks: [{ attempts: [], expectedOutput: { testsToChange: [{ file: "t/a", line: 3, text: "  old", expect: "new" }] } }] };
    expect(planParts(changing).testsToChange).toEqual([{ where: "t/a line 3", before: "old", after: "new", note: "t/a line 3: old → new" }]);
    const lines = [{ file: "deps", line: 3, text: "  a 1", after: "  a 1\n  b 1", why: "Adds b." }, { file: "deps", line: 4, text: "c 1", after: "" }];
    expect(planParts({ ...plan(1, "a"), tasks: [{ attempts: [], expectedOutput: { dependencyChanges: lines } }] }).dependencyChanges).toEqual([
      { where: "deps line 3: Adds b.", before: "  a 1", after: "  a 1\n  b 1", note: "deps line 3: a 1 → a 1 and b 1" },
      { where: "deps line 4", before: "c 1", after: "", note: "deps line 4: c 1 → removed" },
    ]);
    const answers = [{ file: "a", answer: "tests", tests: ["t/a", "t/b"] }, { file: "b", answer: "no test", tests: [] }, { file: "c", answer: "nothing to test" }, { file: "d", answer: "not said", tests: [] }];
    expect(planParts({ ...plan(1, "a"), tasks: [{ attempts: [], expectedOutput: { testedBy: answers } }] }).testedBy).toEqual(["a: t/a, t/b", "b: no test reaches it", "c: nothing to test", "d: the plan could not tell"]);
    expect(planParts(plan(1, "a"))).toEqual({ summary: "", questions: [], decisions: [], answered: [], examples: [], files: [], tests: [], testedBy: [], testsToChange: [], dependencyChanges: [], taskType: null, taskTypeReason: "", risk: null, requirements: [] });
  });

  it("sends only the free text when there are no line comments, and nothing when both are empty", () => {
    expect(joinFeedback([], "  Just this ")).toBe("Just this");
    expect(joinFeedback([], "   ")).toBe("");
  });
});

describe("the diff", () => {
  it("numbers each side and counts what was added and removed", () => {
    const [changed, added] = parseDiff("diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n same\n-old\n+new\ndiff --git a/b.txt b/b.txt\nnew file mode 100644\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n++plus\n\\ No newline at end of file\n");
    expect(changed).toMatchObject({ path: "a.txt", kind: "Changed", added: 1, removed: 1 });
    expect(changed.lines.slice(1)).toEqual([
      { type: "ctx", old: 1, new: 1, text: "same" },
      { type: "del", old: 2, text: "old" },
      { type: "add", new: 2, text: "new" },
    ]);
    expect(added).toMatchObject({ path: "b.txt", kind: "New", added: 1, removed: 0 });
    expect(added.lines[1].text).toBe("+plus");
  });
});

it("colours each side of a hunk whole, and keeps every line's text", () => {
  const lowlight = createLowlight(all);
  const [file] = parseDiff("diff --git a/a.java b/a.java\n--- a/a.java\n+++ b/a.java\n@@ -1,3 +1,3 @@\n /* one\n-   two */ int a;\n+   three */ int b;\n x();\n");
  const tokens = colour(file.lines, (code) => lowlight.highlight(languageOf(file.path), code));
  for (const line of file.lines.slice(1)) expect(tokens.get(line)?.map((token) => token.text).join("")).toBe(line.text);
  expect(tokens.get(file.lines[3])?.[0].className).toBe("hljs-comment");
});

it("shows a ticket once, spoken for by the run waiting for a person, else the newest", () => {
  const row = (id: string, workItemId: string, status: string, day: number) => ({ id, workItemId, status, createdAt: `2026-12-0${day}T00:00:00Z` }) as RunRow;
  const tickets = byTicket([
    row("old-waiting", "a", "AWAITING_PUBLISH_APPROVAL", 1),
    row("first", "b", "COMPLETED", 2),
    row("newer", "a", "BLOCKED", 3),
    row("last", "b", "CANCELED", 4),
  ]);
  expect(tickets.map(({ lead, runs }) => [lead.id, runs.map((run) => run.id)])).toEqual([
    ["last", ["last", "first"]],
    ["old-waiting", ["newer", "old-waiting"]],
  ]);
});

it("says what became of a ticket's pull request, and counts runs the list did not load", () => {
  const outcome = { state: "MERGED", mergedAsWritten: true };
  const runs = [
    { id: "round", workItemId: "a", status: "CANCELED", createdAt: "2026-12-02", outcome: null },
    { id: "root", workItemId: "a", status: "COMPLETED", createdAt: "2026-12-01", outcome, workItem: { title: "t", _count: { executions: 5 } } },
  ] as RunRow[];
  expect(byTicket(runs)[0]).toMatchObject({ outcome, total: 5 });
  expect([outcome, { state: "MERGED", mergedAsWritten: false }, { state: "MERGED", mergedAsWritten: null }, { state: "CLOSED", mergedAsWritten: false }].map((item) => outcomeInfo(item).label)).toEqual([
    "Merged unchanged",
    "Merged after edits",
    "Merged",
    "Closed, not merged",
  ]);
});

it("offers a decision only on the newest pending approval of the kind the run waits for", () => {
  const approval = (type: string, status: string, snapshotHash: string, requestedAt: string) => ({ type, status, snapshotHash, actor: null, comment: null, requestedAt, decidedAt: null });
  const approvals = [approval("PLAN", "APPROVED", "old", "2026-01-01"), approval("PLAN", "PENDING", "new", "2026-01-03"), approval("PLAN", "PENDING", "older", "2026-01-02"), approval("PUBLISH", "PENDING", "change", "2026-01-04")];
  expect(pendingApproval({ status: "AWAITING_PLAN_APPROVAL", approvals })).toEqual({ type: "plan", snapshotHash: "new" });
  expect(pendingApproval({ status: "AWAITING_PUBLISH_APPROVAL", approvals })).toEqual({ type: "publish", snapshotHash: "change" });
  // A status that waits for nobody, and a wait with no pending record, offer nothing.
  expect(pendingApproval({ status: "RUNNING", approvals })).toBeNull();
  expect(pendingApproval({ status: "AWAITING_PLAN_APPROVAL", approvals: approvals.slice(0, 1) })).toBeNull();
});

describe("a run's status", () => {
  const started = (sequence: number, attemptNumber: number) => event(sequence, "GRAPH_ATTEMPT_STARTED", { attemptId: String(sequence), attemptNumber });
  const label = (status: string, ...events: RunEvent[]) => runStatus({ status, events }).label;
  const first = [started(1, 1), event(2, "GRAPH_AGENT_FINISHED"), event(3, "GRAPH_POLICY_PASSED"), event(4, "GRAPH_VERIFICATION_FAILED")];

  it("says the agent works again on a later attempt, though the stored status stays VERIFYING", () => {
    expect(label("VERIFYING", ...first.slice(0, 3))).toBe("Verifying, attempt 1 of 3");
    expect(label("VERIFYING", ...first, started(5, 2), event(6, "GRAPH_AGENT_STEP"))).toBe("Agent working, attempt 2 of 3");
    expect(label("VERIFYING", ...first, started(5, 2), event(6, "GRAPH_AGENT_FINISHED"), event(7, "GRAPH_POLICY_PASSED"))).toBe("Verifying, attempt 2 of 3");
  });
  it("names no attempt before one starts, after a rejected change, or once the run waits or ended", () => {
    expect(label("RUNNING", event(1, "GRAPH_CONTEXT_LOADED"))).toBe("Agent working");
    expect(label("RUNNING", ...first, event(5, "CHANGE_REVISION_REQUESTED"))).toBe("Agent working");
    expect(label("AWAITING_PUBLISH_APPROVAL", ...first)).toBe("Change waiting for you");
    expect(label("BLOCKED", ...first)).toBe("Blocked");
  });
  it("counts to the same number of attempts as the run does", () => {
    const graph = readFileSync(new URL("../../../src/services/agentGraph/executionGraph.ts", import.meta.url), "utf8");
    expect(graph).toContain(`const MAX_ATTEMPTS = ${MAX_ATTEMPTS};`);
  });
});

it("links only to an https pull request and keeps an unknown status readable", () => {
  expect(pullRequestUrl({ artifacts: [{ type: "PULL_REQUEST", storagePath: "javascript:alert(1)" }] })).toBeUndefined();
  expect(statusInfo("SOMETHING").label).toBe("SOMETHING");
});

describe("what a step shows instead of JSON", () => {
  const stepsOf = (events: RunEvent[], calls: ToolCall[] = []) => buildSteps({ events, plans: [], status: "RUNNING" }, calls).flatMap((group) => group.steps);

  it("reads the internal plan, which is stored as JSON text, as a plan", () => {
    const [step] = stepsOf([event(1, "GRAPH_INTERNAL_PLAN_CREATED", { planVersion: 2, internalPlan: JSON.stringify({ summary: "Do it", expectedBehaviour: ["works"], filesToEdit: ["a.txt"], requirements: ["1. It works", "It is fast", "2. steps remain"] }) })]);
    expect(step.plan && planParts(step.plan)).toMatchObject({ summary: "Do it", examples: ["works"], files: ["a.txt"], requirements: ["It works", "It is fast", "2. steps remain"] });
    expect(step.facts).toEqual([]);
    expect(step.technical).toEqual([{ name: "plan version", value: 2 }]);
  });
  it("reads a follow-up round's plan, which holds the first change's one level down", () => {
    const [step] = stepsOf([event(1, "GRAPH_INTERNAL_PLAN_CREATED", { internalPlan: JSON.stringify({ firstChange: { summary: "Change the PR", expectedBehaviour: ["works"] } }) })]);
    expect(step.plan && planParts(step.plan)).toMatchObject({ summary: "Change the PR", examples: ["works"] });
    expect(step.facts).toEqual([]);
  });
  it("shows a changed line without the indentation it shares, and keeps what the change does to it", () => {
    expect(withoutSharedIndent("    <a>1</a>", "    <a>2</a>\n      <b/>")).toEqual({ before: "<a>1</a>", after: "<a>2</a>\n  <b/>" });
    expect(withoutSharedIndent("  x", "")).toEqual({ before: "x", after: "" });
    expect(withoutSharedIndent("", "")).toEqual({ before: "", after: "" });
  });
  it("keeps an internal plan it cannot read as a field, so nothing is lost", () => {
    for (const internalPlan of ["{ cut off", "[]", "plain words"]) {
      const [step] = stepsOf([event(1, "GRAPH_INTERNAL_PLAN_CREATED", { internalPlan })]);
      expect(step.plan).toBeUndefined();
    }
    expect(stepsOf([event(1, "GRAPH_INTERNAL_PLAN_CREATED", { internalPlan: "{ cut off" })])[0].facts).toEqual([{ name: "internal plan", value: "{ cut off" }]);
  });
  it("opens the guidance after a failure, and keeps ids apart from what a person reads", () => {
    const [step] = stepsOf([event(1, "GRAPH_FAILURE_ANALYZED", { guidance: '{"summary":"Missed one","avoid":["x"]}', baseSha: "abc", promptVersion: "v1" })]);
    expect(step.facts).toEqual([{ name: "guidance", value: { summary: "Missed one", avoid: ["x"] } }]);
    expect(step.technical.map((fact) => fact.name)).toEqual(["base sha", "prompt version"]);
  });
  it("puts short fields in one table, a field's own fields as a group, and records and long lists apart", () => {
    const many = ["1", "2", "3", "4", "5", "6"];
    const facts = [{ name: "version", value: 1 }, { name: "coverage", value: { testFiles: 48, untested: many } }, { name: "results", value: [{ check: "a", passed: true }] }, { name: "checks", value: ["a"] }];
    expect(layOut(facts)).toEqual({
      groups: [{ title: "", rows: [{ name: "version", value: 1 }, { name: "checks", value: ["a"] }] }, { title: "coverage", rows: [{ name: "test files", value: 48 }] }],
      apart: [{ name: "results", value: [{ check: "a", passed: true }] }, { name: "untested", value: many }],
    });
    expect(layOut([])).toEqual({ groups: [], apart: [] });
  });
  it("splits an example into given, now and after, and marks what was added", () => {
    expect(exampleOf("Given `a: []`, the code now gives `Bad a`; after the change it gives `Bad a: empty`.")).toEqual({ given: "`a: []`", now: "`Bad a`", after: "`Bad a: empty`", added: ": empty", same: false });
    expect(exampleOf('given `cut("a, b", 5)`, the current code returns an error; after the change it returns `5` with no error.')).toMatchObject({ given: '`cut("a, b", 5)`', now: "an error", after: "`5` with no error", added: "" });
  });
  it("knows an example of what must not change, and leaves one written another way whole", () => {
    expect(exampleOf("Given a valid file, the code now accepts it; after the change it still accepts it.")?.same).toBe(true);
    expect(exampleOf("Given `f(1)`, the code now gives `2`; after the change it gives `2`.")?.same).toBe(true);
    for (const line of ["An empty name is refused.", "Given a list, it is sorted.", ""]) expect(exampleOf(line)).toBeNull();
  });
  it("puts what the reviewer objected to first, once, with the cases that have no test", () => {
    const review = reviewOf(
      {
        checks: { exampleWorks: { answer: "yes", evidence: "seen in a test" }, casesCovered: { answer: "no", evidence: "no empty name" }, somethingNew: { answer: "none", evidence: "x y z" } },
        issues: ["Is every case tested? No: no empty name", "The name is wrong"],
        suggestions: ["Rename"],
      },
      [call({ name: "verdict", status: "FAILED", input: { missingTests: [{ case: "old" }] } }), call({ name: "verdict", input: { missingTests: [{ case: "an empty name" }, "a long name"] } })],
    );
    expect(review.checks.map((check) => [check.answer, check.tone])).toEqual([["no", "danger"], ["yes", "ok"], ["none", "muted"]]);
    expect(review.checks[2].question).toBe("something new");
    expect(review).toMatchObject({ issues: ["The name is wrong"], missing: ["an empty name", "a long name"], suggestions: ["Rename"] });
    expect(reviewOf({})).toMatchObject({ checks: [], issues: [], missing: [], suggestions: [], summary: "" });
  });
});

describe("the collapsed summary", () => {
  it("opens for a decision whatever was chosen before, and stays closed only on the decision it was closed on", () => {
    expect(summaryOpen("plan-1", null, false)).toBe(true);
    expect(summaryOpen("plan-1", "plan-1", true)).toBe(false);
    expect(summaryOpen("plan-2", "plan-1", false)).toBe(true);
    expect(summaryOpen(null, "plan-1", false)).toBe(false);
    expect(summaryOpen(null, "plan-1", true)).toBe(true);
  });
  it("offers a retry only on a ticket's newest run that failed or was blocked, never on one a person stopped", () => {
    const row = (id: string, status: string, second: number, parentExecutionId: string | null = null): RunRow => ({ id, workItemId: "w", status, ticketTitle: null, parentExecutionId, createdAt: at(second), updatedAt: at(second) });
    const failed = row("a", "FAILED", 1);
    expect(canRetry(failed, [failed])).toBe(true);
    expect(canRetry({ ...failed, status: "BLOCKED" }, [failed])).toBe(true);
    expect(canRetry({ ...failed, status: "CANCELED" }, [failed])).toBe(false);
    expect(canRetry(failed, [row("b", "PLANNING", 2), failed])).toBe(false);
    expect(canRetry(row("r", "FAILED", 3, "a"), [failed])).toBe(false);
    // Until the ticket's runs are read, nothing says it is the newest.
    expect(canRetry(failed, [])).toBe(false);
  });
  it("says that something waits before anything else, and never that checks passed when one failed or none ran", () => {
    const mark = (status: string, checks: boolean[] = []) => summaryMark(runStatus({ status, events: [] }), checks.map((passed) => ({ passed }))).label;
    expect(mark("AWAITING_PUBLISH_APPROVAL", [true])).toBe("Waiting for you");
    expect(mark("COMPLETED", [true, true])).toBe("All checks passed");
    expect(mark("COMPLETED", [true, false])).toBe("Done");
    expect(mark("COMPLETED")).toBe("Done");
    expect(mark("BLOCKED", [true])).toBe("Blocked");
  });
});

describe("a tool call as a readable line", () => {
  it("says what was done, to what, and never that a refused call was done", () => {
    expect(describeCall(call({ name: "read_file", input: { path: "a/b.txt", startLine: 1, endLine: 40 } }))).toEqual({ verb: "Read", what: "b.txt", note: "lines 1–40" });
    expect(describeCall(call({ name: "search_code", input: { query: "x", path: "a" }, output: 'No matches for "x".' }))).toEqual({ verb: "Searched for", what: "“x” in a", note: "no matches" });
    expect(describeCall(call({ name: "edit_file", status: "DENIED", input: { path: "a/b.txt" } })).verb).toBe("Tried to edit");
    expect(describeCall(call({ status: "RUNNING", input: { command: "make" } }))).toMatchObject({ verb: "Run", what: "make" });
    expect(describeCall(call({ name: "new_tool", input: null })).verb).toBe("new_tool");
  });
  it("counts the calls that went through, and names the refused ones", () => {
    const edit = (path: string, status = "COMPLETED") => call({ name: "edit_file", status, input: { path } });
    expect(callsSummary([call({ name: "read_file" }), edit("a"), edit("a"), edit("b"), edit("c", "DENIED")])).toBe("1 read, 3 edits in 2 files, 1 refused or in error.");
    expect(callsSummary([])).toBe("");
  });
  it("shows an edit as the lines taken out and put in, and no half of one that was cut", () => {
    expect(editLines({ oldText: "a\nb\nc", newText: "a\nB\nc\nd" })?.map((line) => `${line.type} ${line.text}`)).toEqual(["ctx a", "del b", "add B", "ctx c", "add d"]);
    expect(editLines({ oldText: "", newText: "new" })).toEqual([{ type: "add", text: "new" }]);
    expect(editLines({ oldText: "a", newText: "b\n[cut: 20000 characters]" })).toBeNull();
    expect(editLines({ path: "a" })).toBeNull();
  });
  it("reads the numbered lines of a file, and leaves a refusal as text", () => {
    expect(readLines("a.txt (lines 3-4 of 9)\n3\tone\n4\t\ttwo\n")).toEqual([{ type: "ctx", new: 3, text: "one" }, { type: "ctx", new: 4, text: "\ttwo" }]);
    expect(readLines('File "a.txt" does not exist.')).toBeNull();
  });
});
