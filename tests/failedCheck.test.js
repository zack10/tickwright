const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

// Must be set before config is loaded.
const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), "failed-check-artifacts-"));
const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "failed-check-workspaces-"));
process.env.ARTIFACT_ROOT = artifactRoot;
process.env.WORKSPACE_ROOT = workspaceRoot;
const prisma = require("../dist/db").default;
const { describeFailedCheck, keepFailedCheck } = require("../dist/services/agentGraph/failedCheck");

test.after(() => {
  fs.rmSync(artifactRoot, { recursive: true, force: true });
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

// PR #40's round: the exception was far above the last 4,000 characters, which held only Spring's report and Maven's summary.
test("the next attempt reads the lines that name the failure wherever they are, then the output's end", () => {
  const output = [
    "Starting tests",
    "java.lang.IllegalStateException: Failed to load ApplicationContext",
    "  at org.example.App.main(App.java:12)",
    ...Array.from({ length: 2000 }, (_, i) => `condition report line ${i}`),
    "Tests run: 49, Failures: 0, Errors: 20",
  ].join("\n");
  const text = describeFailedCheck("verify", output);
  assert.match(text, /^The "verify" check failed in verification/);
  assert.match(text, /java\.lang\.IllegalStateException: Failed to load ApplicationContext\n {2}at org\.example\.App\.main/);
  assert.match(text, /The end of its output:\n[\s\S]*Tests run: 49, Failures: 0, Errors: 20$/);
  assert.ok(text.length < 10_000);
  assert.doesNotMatch(describeFailedCheck("lint", "just text\nmore text"), /name a failure/, "no such lines, only the end");
});

test("a failed check's whole output and its configured reports are kept with the attempt; paths outside the repository are not", async () => {
  const created = [];
  prisma.artifact = { create: async ({ data }) => created.push(data) };
  const id = "11111111-1111-1111-1111-111111111111";
  const root = path.join(workspaceRoot, id);
  fs.mkdirSync(path.join(root, "target/surefire-reports"), { recursive: true });
  fs.writeFileSync(path.join(root, "target/surefire-reports/AppTest.txt"), "Errors: 20");
  fs.writeFileSync(path.join(root, "target/surefire-reports/big.xml"), "x".repeat(200));
  const toolchain = { reports: { verify: ["target/surefire-reports", "../outside", "missing"] } };

  await keepFailedCheck(id, "attempt-1", toolchain, { script: "verify", output: "all of it" }, { maxReportBytes: 100 });

  assert.equal(created.length, 2);
  assert.equal(created[0].type, "LOG");
  assert.equal(fs.readFileSync(created[0].storagePath, "utf8"), "all of it");
  assert.deepEqual(created[0].metadata, { check: "verify", kind: "output", bytes: 9 });
  assert.deepEqual(created[1].metadata.files, ["target/surefire-reports/AppTest.txt"], "a file past the size limit is left out");
  assert.deepEqual(created[1].metadata.skipped, ["../outside", "missing"]);
  assert.equal(fs.readFileSync(path.join(created[1].storagePath, "target/surefire-reports/AppTest.txt"), "utf8"), "Errors: 20");

  created.length = 0;
  await keepFailedCheck(id, "attempt-2", {}, { script: "test", output: "o" }, null);
  assert.deepEqual(created.map((artifact) => artifact.metadata.kind), ["output"], "no reports configured: only the output");

  prisma.artifact = { create: async () => { throw new Error("database down"); } };
  await keepFailedCheck(id, "attempt-3", {}, { script: "test", output: "o" }, null);
});
