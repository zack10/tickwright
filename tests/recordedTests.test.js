// Limitation 19: tests of what the code did before a refactor, run by verification on the old code and on the change.
// Docker and git are replaced here; the pipeline test runs them for real.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const workspace = require("../dist/services/workspaceService");
const { alteredRecords, proveRecordedTests, recordedChecks } = require("../dist/services/agentGraph/recordedTests");

const COMMAND = "runner spec/keep";
const recorded = (over = {}) => ({ files: { "spec/keep": "a\nb\n" }, beside: { "spec/list": "keep\n" }, commands: [COMMAND], checks: [], ...over });
const NAME = recordedChecks(recorded())[0].name;

/** Runs the proof with what each run of a command answers, on the change and then on the old code. */
const prove = async (t, { now = { "spec/keep": "a\nb\n", "spec/list": "keep\n" }, withChange = true, again = false, oldCode = true, record = recorded() }) => {
  const root = workspace.workspacePath("recorded-tests-unit");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.rmSync(root, { recursive: true, force: true });
  for (const [file, text] of Object.entries(now)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const seen = { onOldCode: false, ran: [], files: {}, kept: [] };
  for (const [name, fake] of Object.entries({
    prepareVerification: async () => {},
    reclaimPaths: async () => false,
    withPartialChange: async (_id, keep, work) => {
      seen.kept = ["spec/keep", "spec/list", "spec/later", "src/code"].filter(keep);
      seen.onOldCode = !keep("src/code");
      const result = await work();
      for (const [file, text] of Object.entries(now)) fs.writeFileSync(path.join(root, file), text);
      return result;
    },
    verifyWorkspace: async (_id, _toolchain, { run }) => {
      for (const file of Object.keys(record.files)) seen.files[`${seen.onOldCode ? "old" : "new"} ${file}`] = fs.readFileSync(path.join(root, file), "utf8");
      seen.ran.push(...run.map((check) => `${seen.onOldCode ? "old" : "new"}: ${check.name}`));
      const passes = (script) => (seen.onOldCode ? (typeof oldCode === "function" ? oldCode(script) : oldCode) : again);
      return { results: run.map(({ name: script }) => ({ script, passed: passes(script), output: "expected 1, got 2" })) };
    },
  })) t.mock.method(workspace, name, fake);
  const result = await proveRecordedTests("recorded-tests-unit", { image: "i" }, record, [{ script: NAME, passed: withChange, output: "" }], [{ name: "all", command: ["all"] }], [], null, {}, async () => {});
  return { ...result, seen };
};

test("tests that pass on the old code and with the change prove the result stayed the same, run as they were recorded", async (t) => {
  const { proof, broken, seen } = await prove(t, { now: { "spec/keep": "a\nb\nof the new code\n", "spec/list": "keep\nlater\n", "spec/later": "x" }, record: recorded({ checks: ["all"] }) });
  assert.deepEqual([proof.proven, broken], [true, undefined]);
  assert.deepEqual(seen.ran, [`old: ${NAME}`, "old: all"]);
  assert.deepEqual(seen.kept, ["spec/keep", "spec/list"], "neither the code nor a test file written later is there");
  assert.equal(seen.files["old spec/keep"], "a\nb\n", "a line added since may need code only the change has");
});

test("a recorded test that fails with the change and passes on the old code is a changed result", async (t) => {
  const { proof, broken } = await prove(t, { withChange: false });
  assert.equal(proof.proven, false);
  assert.match(broken, /passes on the old code and fails with your change[\s\S]*expected 1, got 2/);
});

test("a recorded test that failed once with the change and passes when run again is not a changed result", async (t) => {
  const { proof, broken } = await prove(t, { withChange: false, again: true });
  assert.deepEqual([proof.proven, broken], [true, undefined]);
});

test("a recorded test that fails on the old code too shows nothing, and is no fault of the change", async (t) => {
  for (const withChange of [true, false]) {
    const { proof, broken, removed } = await prove(t, { withChange, oldCode: false });
    assert.deepEqual([broken, removed], [undefined, undefined], "so the change is not sent back for it");
    assert.match(proof.why, /^on the code before the change, in a new container, this fails: agent's test/);
  }
});

// d3ed414e, 2026-12-26: one command that only worked in the agent's sandbox outweighed the check that proved the change.
test("a recorded command that fails on the old code does not cancel another run that shows the same tests", async (t) => {
  const { proof, broken } = await prove(t, { record: recorded({ checks: ["all"] }), oldCode: (script) => script === "all" });
  assert.deepEqual([proof.proven, proof.why, broken, proof.ignored], [true, undefined, undefined, [NAME]]);
  assert.match(workspace.describeRecordedTests({ recordedTests: proof }), /1 other recorded command failed on the old code in a new container and was not counted/);
});

test("a recorded test file that no counted run covers is named, whatever the other files show", async (t) => {
  const record = recorded({ files: { "spec/keep": "a\nb\n", "spec/other": "c\n" }, commands: [COMMAND, "runner spec/other"] });
  const { proof } = await prove(t, { now: { "spec/keep": "a\nb\n", "spec/other": "c\n", "spec/list": "keep\n" }, record, oldCode: (script) => script === NAME });
  assert.equal(proof.proven, false);
  assert.match(proof.why, /fails: agent's test \(runner spec\/other\)/);
  assert.deepEqual(proof.files, ["spec/other"]);
});

test("a changed result is still caught beside a command that shows nothing", async (t) => {
  const record = recorded({ commands: [COMMAND, "runner spec/keep /tmp/x"] });
  const { broken } = await prove(t, { record, withChange: false, oldCode: (script) => script === NAME });
  assert.match(broken, /passes on the old code and fails with your change/);
});

// go/06, 2026-12-22: gofmt re-spaced the recorded test and 3 of 10 correct runs were sent back.
test("a recorded test whose lines changed since is judged by its recorded copy on both codes, and the person is told", async (t) => {
  const { proof, broken, seen } = await prove(t, { now: { "spec/keep": "a\n  b\n", "spec/list": "keep\n" }, again: true });
  assert.deepEqual([proof.proven, proof.altered, broken], [true, ["spec/keep"], undefined]);
  assert.deepEqual(seen.ran, [`new: ${NAME}`, `old: ${NAME}`]);
  assert.deepEqual(seen.files, { "new spec/keep": "a\nb\n", "old spec/keep": "a\nb\n" });
  assert.match(workspace.describeRecordedTests({ recordedTests: proof }), /passed on the old code and pass with the change\.[^\n]* Lines of spec\/keep were changed after it first passed \(a formatter does this too\)/);
});

test("loosening a recorded test hides nothing: its recorded copy still fails on a result the change altered", async (t) => {
  const { proof, broken } = await prove(t, { now: { "spec/keep": "a\n", "spec/list": "keep\n" }, withChange: true, again: false });
  assert.equal(proof.proven, false);
  assert.match(broken, /passes on the old code and fails with your change/);
});

test("a recorded test file that is gone from the change proves nothing", async (t) => {
  const { proof, removed, seen } = await prove(t, { now: { "spec/list": "keep\n" } });
  assert.equal(removed, true, "the agent took it out, so the change is sent back");
  assert.match(proof.why, /spec\/keep is no longer in the change/);
  assert.deepEqual(seen.ran, []);
  assert.deepEqual(alteredRecords(recorded(), { "spec/keep": "a\nnew\nb\n" }), [], "added lines alter nothing");
});

test("nothing recorded, nothing to prove", async () => {
  assert.deepEqual(await proveRecordedTests("x", {}, null, [], [], [], null, {}, async () => {}), {});
});

test("the person and the reviewer read whether the results were shown to stay the same", () => {
  const { describeVerification } = workspace;
  const { describeChecksRun } = require("../dist/services/agentGraph/executionGraph");
  const verified = (recordedTests) => ({ checksRun: 1, results: [{ script: "all", passed: true, output: "" }], recordedTests });
  const good = verified({ files: ["spec/keep"], commands: [COMMAND], proven: true });
  const bad = verified({ files: ["spec/keep"], commands: [COMMAND], proven: false, why: "it fails there" });
  for (const describe of [describeVerification, describeChecksRun]) {
    assert.match(describe(good), /the tests in spec\/keep, as they were just before the code changed, passed on the old code and pass with the change/);
    assert.match(describe(good), /the checks ran on the whole change, with every test file in it, the ones added later too/);
    assert.match(describe(bad), /\*\*Not shown that results stay the same:\*\*[^\n]*it fails there/);
    assert.doesNotMatch(describe(verified(undefined)), /stay the same/);
  }
});
