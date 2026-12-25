const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const { reviewDiffSafety } = require("../dist/services/agentGraph/diffReview");
const {
  collectRepoContext,
  instructionsOf,
  readInstructionFiles,
} = require("../dist/services/agentGraph/repoContext");
const {
  checkExistingTests,
  onlyAddsLines,
  checkRepositoryPolicy,
} = require("../dist/services/agentGraph/repoPolicy");
const {
  MODE_PROBE_SCRIPT,
  WORKSPACE_RESET_COMMANDS,
} = require("../dist/services/workspaceService");

test("diff review rejects added secrets", () => {
  const result = reviewDiffSafety(
    [
      "diff --git a/src/app.ts b/src/app.ts",
      "+const token = 'ghp_abcdefghijklmnopqrstuvwxyz123456';",
    ].join("\n"),
    ["src/app.ts"],
  );

  assert.equal(result.passed, false);
  assert.match(result.issues.join("\n"), /secret|credential/i);
});

test("diff review leaves manifests to the repository's protected paths, so a project can register a new test", () => {
  const diff = ['diff --git a/package.json b/package.json', '+  "test": "node --test tests/a.test.js tests/new.test.js"'].join("\n");
  assert.equal(reviewDiffSafety(diff, ["package.json"]).passed, true);
  assert.match(checkRepositoryPolicy(["package.json"], { protectedPaths: ["package.json"] }) ?? "", /protected/);
  assert.equal(checkRepositoryPolicy(["package.json"], { protectedPaths: [".github"] }), undefined);
});

test("repo context selects likely relevant files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-graph-"));
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: "node --test" } }),
  );
  await fs.writeFile(path.join(root, "README.md"), "# Demo\n");
  await fs.writeFile(
    path.join(root, "src", "trelloAdapter.ts"),
    "export const syncTrello = () => undefined;\n",
  );

  const context = await collectRepoContext(root, "Fix Trello sync bug", { language: "JavaScript/TypeScript (Node)", checks: { test: ["npm", "run", "test"] } });

  assert.ok(context.fileTree.includes("src/trelloAdapter.ts"));
  assert.deepEqual(context.checks, ["test"]);
  assert.match(context.summary, /Language: JavaScript/);
  assert.ok(context.selectedFiles.includes("src/trelloAdapter.ts"));
  assert.match(context.summary, /src\/trelloAdapter\.ts/);
});

test("the project's instruction files are the configured ones, in order, inside the repository and within the size limit", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "instructions-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "outside-"));
  t.after(() => Promise.all([root, outside].map((dir) => fs.rm(dir, { recursive: true, force: true }))));
  await fs.mkdir(path.join(root, "docs"));
  await fs.writeFile(path.join(root, "docs", "STYLE.md"), "Name tests after the rule.\n");
  await fs.writeFile(path.join(root, "GUIDE.md"), "x".repeat(50));
  await fs.writeFile(path.join(outside, "secret.md"), "outside-text");
  let linked = true;
  await fs.symlink(path.join(outside, "secret.md"), path.join(root, "link.md")).catch(() => (linked = false));

  assert.equal(await readInstructionFiles(root, []), "None are configured for this repository.");
  const text = await readInstructionFiles(root, ["docs/STYLE.md", "missing.md", "../outside/secret.md", "GUIDE.md", ...(linked ? ["link.md"] : [])], 40);
  assert.match(text, /^--- docs\/STYLE\.md\nName tests after the rule\.\n/);
  assert.match(text, /--- missing\.md\n\(not found\)/);
  assert.match(text, /--- \.\.\/outside\/secret\.md\n\(not read: outside the repository/);
  assert.match(text, /--- GUIDE\.md\nx{13}\n\[cut at the size limit\]/, "the rest of the limit, then cut");
  if (linked) assert.match(text, /--- link\.md\n\(not read: outside the repository or through a symbolic link\)/);
  assert.doesNotMatch(text, /outside-text/);
  assert.ok(text.indexOf("docs/STYLE.md") < text.indexOf("GUIDE.md"), "in the configured order");

  const files = instructionsOf({ verificationConfig: { instructionFiles: ["docs/STYLE.md"] }, executionPolicy: { maxInstructionChars: 5000 } });
  assert.deepEqual(files, { files: ["docs/STYLE.md"], maxChars: 5000 });
  const context = await collectRepoContext(root, "t", { checks: {} }, files);
  assert.match(context.instructions, /Name tests after the rule/);
});

test("M5: repo context skips dotfiles and excluded dirs but keeps .env.example", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-graph-"));
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
  await fs.mkdir(path.join(root, ".github"), { recursive: true });
  await fs.writeFile(path.join(root, ".env"), "SECRET=do-not-send\n");
  await fs.writeFile(path.join(root, ".env.example"), "SECRET=\n");
  await fs.writeFile(path.join(root, ".github", "ci.yml"), "on: push\n");
  await fs.writeFile(path.join(root, "dist", "index.js"), "built\n");
  await fs.writeFile(path.join(root, "index.js"), "source\n");

  const context = await collectRepoContext(root, "Fix env handling", { language: "unknown", checks: {} });

  assert.deepEqual(context.fileTree, [".env.example", "index.js"]);
  assert.doesNotMatch(context.summary, /do-not-send/);
});

test("M3: repository policy returns retry feedback instead of throwing", () => {
  assert.equal(checkRepositoryPolicy(["src/a.js"], {}), undefined);
  assert.equal(checkRepositoryPolicy(["src/a.js"], null), undefined);

  const protectedHit = checkRepositoryPolicy(
    ["src/a.js", "package.json", ".github/workflows/ci.yml"],
    {},
  );
  assert.match(protectedHit, /package\.json, \.github\/workflows\/ci\.yml/);
  assert.doesNotMatch(protectedHit, /src\/a\.js/);

  // Only a path or a folder prefix counts, not a name that merely starts with it.
  assert.equal(
    checkRepositoryPolicy(["package.json.bak", ".githubrc"], {}),
    undefined,
  );

  const tooMany = checkRepositoryPolicy(["a", "b", "c"], { maxChangedFiles: 2 });
  assert.match(tooMany, /touches 3 files; the limit is 2/);

  const custom = checkRepositoryPolicy(["tests/a.test.js"], {
    protectedPaths: ["tests"],
  });
  assert.match(custom, /tests\/a\.test\.js/);
});

test("M2: workspace reset drops edits and new files but keeps node_modules", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-reset-"));
  const git = (...args) =>
    execFileAsync("git", args, { cwd: root }).then((result) => result.stdout);
  await git("init", "--quiet");
  await git("config", "core.autocrlf", "false");
  await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n");
  await fs.writeFile(path.join(root, "index.js"), "original\n");
  await git("add", ".");
  await git(
    "-c", "user.name=test", "-c", "user.email=test@localhost",
    "commit", "--quiet", "-m", "base",
  );

  // A failed attempt: an edit, a new file, an intent-to-add entry (as
  // changedFiles leaves behind) and a new folder.
  await fs.writeFile(path.join(root, "index.js"), "broken\n");
  await fs.writeFile(path.join(root, "added.js"), "new\n");
  await fs.mkdir(path.join(root, "lib"));
  await fs.writeFile(path.join(root, "lib", "helper.js"), "new\n");
  await git("add", "-N", ".");
  await fs.mkdir(path.join(root, "node_modules", "dep"), { recursive: true });
  await fs.writeFile(path.join(root, "node_modules", "dep", "index.js"), "dep\n");

  // Same commands the container runs, without the leading "git".
  for (const command of WORKSPACE_RESET_COMMANDS) await git(...command.slice(1));

  assert.equal(await fs.readFile(path.join(root, "index.js"), "utf8"), "original\n");
  await assert.rejects(fs.access(path.join(root, "added.js")));
  await assert.rejects(fs.access(path.join(root, "lib")));
  await fs.access(path.join(root, "node_modules", "dep", "index.js"));
  assert.equal(await git("status", "--porcelain"), "");
});

test(
  "a clone keeps file modes, so a new script made executable reaches the diff, unless files the host writes look executable",
  { skip: process.platform === "win32" && "file modes need a Linux file system" },
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-mode-"));
    const git = (...args) => execFileAsync("git", args, { cwd: root }).then((result) => result.stdout);
    const probe = async (probeMode) => {
      await fs.writeFile(path.join(root, ".git", "mode-probe"), "", { mode: probeMode });
      await execFileAsync("sh", ["-c", MODE_PROBE_SCRIPT], { cwd: root });
      await assert.rejects(fs.access(path.join(root, ".git", "mode-probe")));
      return (await git("config", "core.fileMode")).trim();
    };
    await git("init", "--quiet");
    await git("-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "--quiet", "--allow-empty", "-m", "base");

    // A Windows bind mount shows every file the host writes as executable.
    assert.equal(await probe(0o777), "false");
    assert.equal(await probe(0o644), "true");

    // jq-2624 run 9: the agent's chmod +x on a new test script.
    await fs.writeFile(path.join(root, "run-tests"), "#!/bin/sh\n");
    await fs.chmod(path.join(root, "run-tests"), 0o755);
    await git("add", "-N", ".");
    assert.match(await git("-c", "core.hooksPath=/dev/null", "diff"), /new file mode 100755/);
  },
);

test("implement replies without usable FILE blocks are rejected with a specific reason", () => {
  const { fileActionsError } = require("../dist/services/agentGraph/outputFormat");
  const { parseAgentOutput } = require("../dist/utils/llmUtils");
  const check = (raw) => fileActionsError(raw, parseAgentOutput(raw).actions);

  // The shape Gemini returned in the first benchmark run.
  const arrayReply = '```json\n{\n  "actions": [\n    { "file": "src/pagination.js", "content": "x" }\n  ]\n}\n```';
  assert.match(check(arrayReply), /must be one string of FILE blocks, not an array/);
  assert.match(check('{"actions": {"file": "a.js"}}'), /not object/);
  assert.match(check('{"actions": ""}'), /no FILE blocks/);
  assert.match(check("I could not find the bug."), /no FILE blocks/);
  assert.match(check(JSON.stringify({ actions: "FILE: a.js\nno fence" })), /missing an opening fence/);

  const good = JSON.stringify({ actions: "FILE: src/a.js\n```js\nmodule.exports = 1;\n```" });
  assert.equal(check(good), undefined);
});

test("an approved plan lets only its own lines of an existing test go; every other line must stay", () => {
  const { withoutApprovedLines } = require("../dist/services/agentGraph/repoPolicy");
  const base = "a\n  old\nb\n";
  const approved = [{ file: "test/x", line: 2, text: "old", expect: "new" }];
  const rest = withoutApprovedLines(base, "test/x", approved);
  assert.equal(onlyAddsLines(rest, "a\n  new\nb\n"), true);
  assert.equal(onlyAddsLines(rest, "a\n  new\n"), false, "another line removed");
  assert.equal(onlyAddsLines(withoutApprovedLines(base, "test/y", approved), "a\n  new\nb\n"), false, "another file");
  assert.equal(onlyAddsLines(withoutApprovedLines(base, "test/x", [{ ...approved[0], line: 3 }]), "a\nb\n"), false, "the text is not on that line");
});

test("existing tests may not be modified or deleted by any means; new tests and added lines are allowed", () => {
  const isTest = (file) => file.startsWith("tests/");
  assert.equal(
    checkExistingTests(
      [
        { status: "M", file: "src/a.py" },
        { status: "A", file: "tests/test_new.py" },
        { status: "D", file: "src/old.py" },
      ],
      isTest,
    ),
    undefined,
  );
  const violation = checkExistingTests(
    [
      { status: "M", file: "tests/test_a.py" },
      { status: "D", file: "tests/test_b.py" },
      { status: "T", file: "tests/test_c.py" },
    ],
    isTest,
  );
  assert.match(violation, /tests\/test_a\.py \(modified\), tests\/test_b\.py \(deleted\), tests\/test_c\.py \(modified\)/);

  // Limitation 36 (catch2): the project's list of tests is a file under tests/; a line added there is allowed.
  const list = { status: "M", file: "tests/CMakeLists.txt" };
  assert.equal(checkExistingTests([list], isTest, (file) => file === "tests/CMakeLists.txt"), undefined);
  const deleted = checkExistingTests([list, { status: "D", file: "tests/test_b.py" }], isTest, () => true);
  assert.match(deleted, /deleted: tests\/test_b\.py \(deleted\)\./, "a deleted file never counts as lines added");

  const base = "set(TESTS\r\n  a.cpp\r\n  b.cpp\r\n)\r\n";
  assert.equal(onlyAddsLines(base, "set(TESTS\n  a.cpp\n  new.cpp\n  b.cpp\n)\n# more\n"), true, "line endings do not matter");
  assert.equal(onlyAddsLines(base, "set(TESTS\n  a.cpp\n)\n"), false, "a removed line");
  assert.equal(onlyAddsLines(base, "set(TESTS\n  a.cpp\n  b.cpp new.cpp\n)\n"), false, "a changed line");
  assert.equal(onlyAddsLines(base, "set(TESTS\n  b.cpp\n  a.cpp\n)\n"), false, "reordered lines");
  assert.equal(onlyAddsLines("a\na\n", "a\nb\n"), false, "a repeated line must be kept as often");
  assert.equal(onlyAddsLines("", "anything\n"), true);
  assert.match(violation, /put new tests in new lines or new files/);
});

test("a diff splits per file under the path the file has after the change, so its test files can be applied alone", () => {
  const { splitDiff } = require("../dist/services/workspaceService");
  const diff = [
    "diff --git a/src/Reader.java b/src/Reader.java\nindex 1..2 100644\n--- a/src/Reader.java\n+++ b/src/Reader.java\n@@ -1 +1 @@\n-a\n+b\n",
    "diff --git a/src/test/ReaderTest.java b/src/test/ReaderTest.java\nnew file mode 100644\n--- /dev/null\n+++ b/src/test/ReaderTest.java\n@@ -0,0 +1 @@\n+test\n",
  ];
  const parts = splitDiff(diff.join(""));
  assert.deepEqual(parts.map((part) => part.file), ["src/Reader.java", "src/test/ReaderTest.java"]);
  assert.equal(parts.map((part) => part.text).join(""), diff.join(""), "nothing is lost between the parts");
  assert.deepEqual(splitDiff(""), []);
});

test("a finding answered fixed whose test does not show it is sent back with the finding, the test and why", () => {
  const { describeUnprovenFindings } = require("../dist/services/agentGraph/executionGraph");
  const text = describeUnprovenFindings([{ number: 1, test: "reportsOversizedFirstDataRecord", why: "passes without your change to the files that are not tests (command: ./mvnw test)" }]);
  assert.match(text, /- Feedback 1: the test "reportsOversizedFirstDataRecord" passes without your change/);
  assert.match(text, /fails on the code without your change because of what the finding describes, and passes with it/);
  assert.match(text, /call answer_finding again with the command that runs only that test/);
});

// Row 84: the BOM ticket's plan named only its new test file; a round's plan sits under firstChange.
test("a change counts as tests-only when the approved plan names only test files and the diff touches only test files", () => {
  const { plannedTestsOnly } = require("../dist/services/agentGraph/executionGraph");
  const isTest = (file) => file.startsWith("src/test/");
  const plan = (filesToEdit) => JSON.stringify({ summary: "s", filesToEdit });
  assert.equal(plannedTestsOnly(plan(["src/test/BomTest.java"]), ["src/test/BomTest.java"], isTest), true);
  assert.equal(plannedTestsOnly(plan(["src/test/BomTest.java"]), ["src/test/BomTest.java", "src/main/Csv.java"], isTest), false, "the diff changed code");
  assert.equal(plannedTestsOnly(plan(["src/main/Csv.java", "src/test/BomTest.java"]), ["src/test/BomTest.java"], isTest), false, "the plan meant to change code");
  assert.equal(plannedTestsOnly(plan([]), ["src/test/BomTest.java"], isTest), false, "a plan that names no file says nothing");
  assert.equal(plannedTestsOnly(JSON.stringify({ firstChange: { filesToEdit: ["src/test/BomTest.java"] } }), ["src/test/BomTest.java"], isTest), false, "a round never qualifies");
  assert.equal(plannedTestsOnly("No internal plan was produced.", ["src/test/BomTest.java"], isTest), false);
});

// Row 128: dynamic-csv PR #67, round 1: the review asked only for test clean-up and was rejected three times for changing no code.
test("a follow-up round counts as tests-only when only people asked for changes and the diff touches only test files", () => {
  const { requestedTestsOnly } = require("../dist/services/agentGraph/executionGraph");
  const isTest = (file) => file.startsWith("src/test/");
  const files = ["src/test/ContextTest.java", "src/test/PreservationTest.java"];
  const review = { source: "PR_REVIEW", fromBot: false, requestsChanges: true };
  assert.equal(requestedTestsOnly([review], files, isTest), true);
  assert.equal(requestedTestsOnly([{ ...review, source: "TICKET_REPLY" }, { ...review, requestsChanges: false }], files, isTest), true, "a comment that is context only does not matter");
  assert.equal(requestedTestsOnly([review], [...files, "src/main/Loader.java"], isTest), false, "the diff changed code");
  assert.equal(requestedTestsOnly([review], [], isTest), false, "nothing changed");
  assert.equal(requestedTestsOnly([review, { ...review, source: "CI_CHECK" }], files, isTest), false, "a check failed");
  assert.equal(requestedTestsOnly([review, { ...review, fromBot: true, requestsChanges: false }], files, isTest), false, "a review bot reported a problem");
  assert.equal(requestedTestsOnly([{ ...review, requestsChanges: false }], files, isTest), false, "nobody asked for a change");
  assert.equal(requestedTestsOnly([], files, isTest), false);
});

test("the kind of task sets the run's gates, and no type keeps the ones every run had", () => {
  const { taskTypeGates } = require("../dist/services/agentGraph/executionGraph");
  const plan = JSON.stringify({ filesToEdit: ["README.md"] });
  const today = { notRequiredFor: undefined, needsNewTest: false, plannedFiles: undefined, recordsBehaviour: false };
  assert.deepEqual(taskTypeGates(undefined, plan), today);
  assert.deepEqual(taskTypeGates("bug fix", plan), today);
  assert.deepEqual(taskTypeGates("feature", plan), { notRequiredFor: "feature", needsNewTest: true, plannedFiles: undefined, recordsBehaviour: false });
  assert.deepEqual(taskTypeGates("refactor", plan), { notRequiredFor: "refactor", needsNewTest: false, plannedFiles: undefined, recordsBehaviour: true });
  assert.equal(taskTypeGates("refactor", JSON.stringify({ firstChange: { filesToEdit: ["a"] } })).recordsBehaviour, false, "a follow-up round records nothing");
  assert.deepEqual(taskTypeGates("tests or docs", plan).plannedFiles, ["README.md"]);
  assert.equal(taskTypeGates("tests or docs", JSON.stringify({ firstChange: { filesToEdit: ["README.md"] } })).plannedFiles, undefined, "a round follows its feedback, not the first plan's files");
});

test("the final diff of tests or docs work is held to the planned files, whatever command changed them", () => {
  const { checkPlannedFiles } = require("../dist/services/agentGraph/repoPolicy");
  const isTest = (file) => file.startsWith("tests/");
  assert.equal(checkPlannedFiles(["tests/a", "docs/x/y", "README.md"], ["docs/", ".\\README.md"], isTest), undefined);
  assert.match(checkPlannedFiles(["src/a", "docs-old/x"], ["docs"], isTest), /not src\/a, docs-old\/x\./);
});

test("the cases to account for are the plan's examples, then what the last review asked for; a round has only the latter", () => {
  const { casesOf } = require("../dist/services/agentGraph/executionGraph");
  const { describeCases } = require("../dist/services/sandbox/tools");
  const asked = [{ case: "CLI log", mustReach: ["CommandLineRunner"] }];
  const first = casesOf(JSON.stringify({ expectedBehaviour: ["adds", " ", 3, "subtracts"] }), asked);
  assert.deepEqual(first.list, [{ text: "adds" }, { text: "subtracts" }, { text: "CLI log", mustReach: ["CommandLineRunner"] }]);
  assert.match(describeCases(first), /^1\. adds\n2\. subtracts\n3\. CLI log \(the last review found no test for this; a test of it uses CommandLineRunner\)$/);
  assert.deepEqual(casesOf(JSON.stringify({ firstChange: { expectedBehaviour: ["adds"] } }), asked).list.length, 1);
  for (const plan of ["", "not json", "null"]) assert.deepEqual(casesOf(plan).list, [], plan);
  assert.match(describeCases(casesOf("")), /^None/);
});

test("dependency files are locked on top of the protected paths, whichever setting names those", () => {
  const { lockedPaths, dependencyFilesUnknown } = require("../dist/services/agentGraph/repoPolicy");
  const toolchain = { protectedPaths: [".github"], dependencyFiles: ["deps.lock"] };
  assert.deepEqual(lockedPaths(null, toolchain), [".github", "deps.lock"]);
  const policy = { protectedPaths: ["ci"] };
  assert.deepEqual(lockedPaths(policy, toolchain), ["ci", "deps.lock"], "the policy replaces the protected paths only");
  assert.match(checkRepositoryPolicy(["deps.lock"], { ...policy, protectedPaths: lockedPaths(policy, toolchain) }) ?? "", /protected paths: deps\.lock/);

  assert.equal(dependencyFilesUnknown(null, { protectedPaths: [".github"] }), true, "only the defaults are locked");
  assert.equal(dependencyFilesUnknown(null, { protectedPaths: [".github"], dependencyFiles: [] }), false, "a project without any said so");
  assert.equal(dependencyFilesUnknown(null, { protectedPaths: [".github", "deps.txt"] }), false, "set up before the setting existed");
  assert.equal(dependencyFilesUnknown(policy, { protectedPaths: [".github"] }), false);
});

test("added legal notices are found with their file, and code that only says license is not", () => {
  const { addedLegalLines, describeForApprover } = require("../dist/services/agentGraph/diffReview");
  const diff = [
    "diff --git a/src/A.x b/src/A.x", "--- /dev/null", "+++ b/src/A.x", "@@ -0,0 +1,4 @@",
    "+/* Copyright (C) 2024 Google Inc. */", "+const licenseKey = 1;", "+++ all rights reserved", "+// SPDX-License-Identifier: MIT",
    "diff --git a/b.x b/b.x", "--- a/b.x", "+++ b/b.x", "@@ -1,2 +1,1 @@", "-// Copyright 2010 Someone", " // Licensed under the Apache License",
  ].join("\n");
  assert.deepEqual(addedLegalLines(diff), [
    { file: "src/A.x", text: "/* Copyright (C) 2024 Google Inc. */" },
    { file: "src/A.x", text: "++ all rights reserved" },
    { file: "src/A.x", text: "// SPDX-License-Identifier: MIT" },
  ]);
  assert.deepEqual(describeForApprover([], false), []);
  assert.match(describeForApprover(addedLegalLines(diff), true).join("\n"), /New legal text in src\/A\.x.*2024 Google Inc[\s\S]*do not name its dependency files/);
  assert.equal(describeForApprover(Array.from({ length: 12 }, (_, index) => ({ file: "a", text: `Copyright ${index}` })), false).at(-1), "2 more new lines of legal text");
});

// Limitation 52.
test("approved dependency lines replace exactly the lines they name and keep the file's line endings", () => {
  const { withDependencyChanges } = require("../dist/services/agentGraph/repoPolicy");
  const change = (line, text, after) => ({ file: "deps", line, text, after, why: "" });
  const file = "[deps]\r\n  a = 1\r\n  b = 1\r\n";
  assert.equal(withDependencyChanges(file, [change(2, "  a = 1", "  a = 2")]), "[deps]\r\n  a = 2\r\n  b = 1\r\n");
  assert.equal(withDependencyChanges(file, [change(2, "  a = 1", "  a = 1\n  c = 1"), change(3, "  b = 1", "")]), "[deps]\r\n  a = 1\r\n  c = 1\r\n", "an added line does not move the lines after it");
  assert.equal(withDependencyChanges("a\nb", [change(2, "b", "b\nc")]), "a\nb\nc", "a last line without a line end");
  assert.equal(withDependencyChanges(file, [change(2, "a = 1", "a = 2")]), undefined, "a line that is not the one named");
  assert.equal(withDependencyChanges(file, [change(9, "x", "y")]), undefined);
  assert.equal(withDependencyChanges(file, [change(2, "  a = 1", "  a = 2"), change(2, "  a = 1", "  a = 3")]), undefined, "a line changed twice");
});

test("a dependency line that is changed or removed replaces a dependency, and one that only gains a neighbour does not", () => {
  const { replacesDependency } = require("../dist/services/agentGraph/repoPolicy");
  const replaces = (text, after) => replacesDependency({ text, after });
  assert.equal(replaces("tool>=21", "tool>=21.3"), true, "the old text inside the new one is still another version");
  assert.equal(replaces("tool 1", ""), true);
  assert.equal(replaces("tool 1", "tool 2\nextra 1"), true);
  assert.equal(replaces("tool==2", "tool==2.*"), true);
  assert.equal(replaces("tool 1", "tool 1\nextra 1"), false);
  assert.equal(replaces("tool 1", "extra 1\r\ntool 1"), false);
  assert.equal(replaces('    "tool": "1"', '    "tool": "1",\n    "extra": "1"'), false, "a separator before the next entry");
});

test("a plan may open dependency files, never CI files or what another rule protects", () => {
  const { opensToPlan } = require("../dist/services/agentGraph/repoPolicy");
  const toolchain = { protectedPaths: [".github", "deps.toml"], dependencyFiles: ["deps.toml", "vendor", ".github/requirements.txt", "infra/deps.lock"] };
  assert.equal(opensToPlan("deps.toml", null, toolchain), true, "naming a file in both lists still lets a person approve its lines");
  assert.equal(opensToPlan("vendor/a/b", null, toolchain), true);
  assert.equal(opensToPlan(".github/requirements.txt", null, toolchain), false, "CI runs with more rights than the change");
  assert.equal(opensToPlan(".github/requirements.txt", { protectedPaths: [] }, toolchain), false);
  assert.equal(opensToPlan("infra/deps.lock", { protectedPaths: ["infra"] }, toolchain), false);
  assert.equal(opensToPlan("src/a", null, toolchain), false);
  assert.equal(opensToPlan("deps.toml", null, { protectedPaths: [] }), false, "nobody has named any");
});

test("the planner is told which dependency files it may change, or why it may not", () => {
  const { dependenciesForPlanner } = require("../dist/services/agentGraph/dependencies");
  const toolchain = { setup: ["tool", "install"], protectedPaths: [], dependencyFiles: ["deps.toml"] };
  assert.equal(dependenciesForPlanner(null, toolchain), "They are listed in: deps.toml. Approved lines are installed with: tool install");
  assert.match(dependenciesForPlanner(null, { ...toolchain, updateDependencies: ["tool", "update"] }), /with: tool update$/);
  assert.match(dependenciesForPlanner(null, { ...toolchain, dependencyFiles: undefined }), /cannot change this project's dependencies: nobody has said/);
  assert.match(dependenciesForPlanner(null, { ...toolchain, dependencyFiles: [] }), /name no file/);
  assert.match(dependenciesForPlanner(null, { ...toolchain, setup: null }), /no command to install them/);
});

test("the person approving reads only the lines a comparison changed, and the reviewer which differences count", () => {
  const { describeComparisonsForApprover, describeComparisonsForReviewer } = require("../dist/services/agentGraph/comparison");
  const result = (old, now, passed = true) => ({ command: "probe", files: [], same: false, old: { passed: true, output: old }, now: { passed, output: now } });
  const note = (...args) => describeComparisonsForApprover([result(...args)])[0];
  assert.equal(note("a: 1\nb: none\nc: 3", "a: 1\nb: 2\nc: 3"), "Compared with the old version, different result: probe → 1 of 3 lines differ: old: b: none → new: b: 2");
  assert.match(note("a\nb", "a"), /old: a b → new: a$/, "lines that cannot be paired are shown whole");
  assert.match(note("a", "a broke", false), /old: a → new: failed: a broke$/);
  assert.match(note(Array(9).fill("x").join("\n"), Array(9).fill("y").join("\n")), /^.*9 of 9 lines differ: (old: x → new: y; ){5}and 4 more$/);
  const review = describeComparisonsForReviewer([result("b: none", "b: 2")]);
  assert.match(review, /a result the old version gave and that is now another one is an issue, never only a suggestion/);
  assert.match(review, /gave no result for, and that now work for that same reason.*suggestions/);
  assert.match(review, /old version gave: b: none\n {2}this change gives: b: 2/);
});
