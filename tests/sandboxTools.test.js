const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { PLAN_TOOLS, REVIEW_TOOLS, SANDBOX_TOOLS, agentTestCheck, describeReproduction, executeTool } = require("../dist/services/sandbox/tools");
const { PLAN_LEAST_TOKENS, runPlanner } = require("../dist/services/agentGraph/planner");
const { REVIEW_LEAST_TOKENS, runReviewer } = require("../dist/services/agentGraph/reviewer");
const { readingAllowance } = require("../dist/services/agentGraph/agentLoop");
const { json, runRecordedTool } = require("../dist/services/sandbox/toolRunner");
const { fsRepoFiles, isTestFile, resolveToolchain } = require("../dist/services/toolchain");

/** A throwaway repository: src, an existing test, a protected file, git metadata. */
const workspace = (t, overrides = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-tools-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = {
    "package.json": '{ "scripts": { "test": "node --test" } }\n',
    "src/math.js": "function add(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add };\n",
    "src/dup.js": "x = 1;\nx = 1;\n",
    "tests/math.test.js": "// existing test\n",
    "node_modules/lib/index.js": "ignored\n",
    ".git/config": "[core]\n",
  };
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  const checks = [];
  const commands = [];
  const { toolchain } = resolveToolchain(fsRepoFiles(root), {});
  // Tracked at the base commit: everything but node_modules and .git.
  const baseFiles = new Set(Object.keys(files).filter((file) => !/^(node_modules|\.git)\//.test(file)));
  const ctx = {
    root,
    protectedPaths: ["package.json", "package-lock.json", ".github"],
    checkScripts: ["test"],
    runCheck: async (check) => {
      checks.push(check);
      return { exitCode: 1, timedOut: false, output: "1 failing: expected 3, got -1" };
    },
    runCommand: async (command, timeoutMs) => {
      commands.push({ command, timeoutMs });
      return { exitCode: 0, timedOut: false, output: "ok" };
    },
    isTestFile: (file) => isTestFile(toolchain, file),
    isBaseFile: (file) => baseFiles.has(file),
    // Most tests are about other rules: the problem counts as already shown.
    reproduction: { shown: true, newTest: false },
    ...overrides,
  };
  return { root, ctx, checks, commands };
};

const run = (ctx, name, args) => executeTool(ctx, name, args);
const YES_TO_EVERY_CHECK = {
  sourceChanged: { answer: "yes", evidence: "src/math.js:2" },
  newCodeCalled: { answer: "yes", evidence: "subtract is called by src/index.js:4" },
  testsCallExistingCode: { answer: "yes", evidence: "test/math.test.js calls subtract" },
  exampleWorks: { answer: "yes", evidence: "subtract(5, 3) is 2 in test/math.test.js:3" },
  casesCovered: { answer: "yes", evidence: "the one case: test/math.test.js:3" },
};

test("every tool definition has a name, description and object schema", () => {
  assert.deepEqual(
    SANDBOX_TOOLS.map((tool) => tool.name),
    ["list_files", "read_file", "search_code", "edit_file", "run_check", "run_command", "skip_reproduction", "finish"],
  );
  for (const tool of SANDBOX_TOOLS) {
    assert.ok(tool.description.length > 20, tool.name);
    assert.equal(tool.parameters.type, "object", tool.name);
  }
});

test("list_files skips node_modules and .git", async (t) => {
  const { ctx } = workspace(t);
  const result = await run(ctx, "list_files", {});
  assert.equal(result.status, "COMPLETED");
  assert.deepEqual(result.output.split("\n"), ["package.json", "src/dup.js", "src/math.js", "tests/math.test.js"]);
});

test("read_file returns numbered line ranges and says how to continue", async (t) => {
  const { root, ctx } = workspace(t);
  const whole = await run(ctx, "read_file", { path: "src/math.js" });
  assert.match(whole.output, /^src\/math.js \(lines 1-5 of 5\)\n1\tfunction add\(a, b\) \{\n2\t  return a - b;/);
  // What a model copies after the tab is the line exactly as the file has it.
  const copied = whole.output.split("\n").slice(1, 3).map((line) => line.slice(line.indexOf("\t") + 1)).join("\n");
  assert.ok(fs.readFileSync(path.join(root, "src/math.js"), "utf8").includes(copied));

  fs.writeFileSync(path.join(root, "big.js"), Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n"));
  const first = await run(ctx, "read_file", { path: "big.js" });
  assert.match(first.output, /lines 1-400 of 1000/);
  assert.match(first.output, /call read_file with startLine 401/);
  const range = await run(ctx, "read_file", { path: "big.js", startLine: 990, endLine: 2000 });
  assert.match(range.output, /lines 990-1000 of 1000\)\n990\tline 990/);
});

test("paths outside the repository, git metadata and symlinks are denied", async (t) => {
  const { root, ctx } = workspace(t);
  for (const bad of ["../outside.js", path.resolve(root, "..", "x.js"), ".git/config", "src/../../x"]) {
    const result = await run(ctx, "read_file", { path: bad });
    assert.equal(result.status, "DENIED", bad);
  }
  assert.equal((await run(ctx, "edit_file", { path: ".git/hooks/pre-commit", oldText: "", newText: "evil" })).status, "DENIED");

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "secret.txt"), "host secret");
  try {
    fs.symlinkSync(outside, path.join(root, "linked"), "junction");
  } catch {
    t.skip("symlinks not permitted on this machine");
    return;
  }
  const leaked = await run(ctx, "read_file", { path: "linked/secret.txt" });
  assert.equal(leaked.status, "DENIED");
  assert.doesNotMatch(leaked.output, /host secret/);
  assert.equal((await run(ctx, "edit_file", { path: "linked/new.txt", oldText: "", newText: "x" })).status, "DENIED");
  assert.doesNotMatch((await run(ctx, "list_files", {})).output, /secret/);
});

test("edit_file replaces exactly one occurrence and keeps CRLF files intact", async (t) => {
  const { root, ctx } = workspace(t);
  const fixed = await run(ctx, "edit_file", { path: "src/math.js", oldText: "return a - b;", newText: "return a + b;" });
  assert.equal(fixed.status, "COMPLETED");
  assert.match(fs.readFileSync(path.join(root, "src/math.js"), "utf8"), /return a \+ b;/);

  assert.match((await run(ctx, "edit_file", { path: "src/math.js", oldText: "nope", newText: "x" })).output, /not found/);
  assert.match((await run(ctx, "edit_file", { path: "src/dup.js", oldText: "x = 1;", newText: "y" })).output, /appears 2 times/);
  assert.match((await run(ctx, "edit_file", { path: "src/missing.js", oldText: "a", newText: "b" })).output, /does not exist/);

  fs.writeFileSync(path.join(root, "src/crlf.js"), "const a = 1;\r\nconst b = 2;\r\n");
  await run(ctx, "edit_file", { path: "src/crlf.js", oldText: "const a = 1;\nconst b = 2;", newText: "const a = 1;\nconst b = 3;" });
  assert.equal(fs.readFileSync(path.join(root, "src/crlf.js"), "utf8"), "const a = 1;\r\nconst b = 3;\r\n");
});

// Pipeline CI, 2026-11-28: a reset in a root container left src/math.js unwritable, and every second attempt lost its fix.
// Root may write a read-only file, so nothing is refused there, as in Tickwright's own workspaces (2026-12-28).
test("edit_file gives a file it may not write back to this process once, then writes it; without a way to, it fails", { skip: process.getuid?.() === 0 && "root may write a read-only file" }, async (t) => {
  const { root, ctx } = workspace(t);
  const target = path.join(root, "src/math.js");
  fs.chmodSync(target, 0o444);
  t.after(() => fs.existsSync(target) && fs.chmodSync(target, 0o644));
  const reclaimed = [];
  ctx.reclaimPaths = async (paths) => {
    reclaimed.push(paths);
    fs.chmodSync(target, 0o644);
    return true;
  };
  assert.equal((await run(ctx, "edit_file", { path: "src/math.js", oldText: "return a - b;", newText: "return a + b;" })).status, "COMPLETED");
  assert.deepEqual(reclaimed, [["src", "src/math.js"]]);
  assert.match(fs.readFileSync(target, "utf8"), /return a \+ b;/);

  fs.chmodSync(target, 0o444);
  ctx.reclaimPaths = async () => false;
  const refused = await run(ctx, "edit_file", { path: "src/math.js", oldText: "return a + b;", newText: "return a * b;" });
  assert.notEqual(refused.status, "COMPLETED");
  assert.match(fs.readFileSync(target, "utf8"), /return a \+ b;/);
});

test("only the existing test lines the approved plan lists can be changed", async (t) => {
  const { ctx } = workspace(t);
  const base = "// existing test\n";
  ctx.baseContent = async () => base;
  ctx.approvedTestLines = [{ file: "tests/math.test.js", line: 1, text: "// something else", expect: "new" }];
  const wrongText = await run(ctx, "edit_file", { path: "tests/math.test.js", oldText: "// existing test", newText: "// new result" });
  assert.equal(wrongText.status, "DENIED", "an approval names the line's text too");
  ctx.approvedTestLines = [{ file: "tests/math.test.js", line: 1, text: "// existing test", expect: "new" }];
  const approved = await run(ctx, "edit_file", { path: "tests/math.test.js", oldText: "// existing test", newText: "// new result" });
  assert.equal(approved.status, "COMPLETED");
});

test("submit_plan keeps only tests to change that name a real line of an existing test", async (t) => {
  const { ctx } = workspace(t);
  ctx.requirements = { list: [], refusals: 0 };
  const change = (file, text) => ({ file, line: 1, text, expect: "new" });
  const plan = { summary: "s", expectedBehaviour: ["e"], risk: "low", testsToChange: [change("tests/math.test.js", "// existing test"), change("src/math.js", "x"), change("tests/math.test.js", "made up")] };
  const result = await executeTool(ctx, "submit_plan", plan, PLAN_TOOLS);
  assert.equal(result.status, "FAILED");
  assert.match(result.output, /not a line of an existing test file/);
  assert.deepEqual(result.plan.testsToChange, [plan.testsToChange[0]], "a permission that names no real test line is never shown");
  assert.equal(result.plan.questions.filter((question) => question.includes("does not include it")).length, 2, "and the person is told what was left out");

  ctx.limits = { maxTestChangeLines: 0 };
  const none = await executeTool(ctx, "submit_plan", { ...plan, testsToChange: [plan.testsToChange[0]] }, PLAN_TOOLS);
  assert.match(none.output, /this repository allows 0/);
  assert.deepEqual(none.plan.testsToChange, []);
});

// Limitation 52: a person approves these lines, so each must be the real line of a real dependency file.
test("submit_plan keeps only dependency lines that can be written exactly as given", async (t) => {
  const { root, ctx } = workspace(t);
  fs.writeFileSync(path.join(root, "deps.list"), "[deps]\r\n  a = 1\r\n  b = 1\r\n");
  ctx.requirements = { list: [], refusals: 0 };
  ctx.dependencyFile = (file) => file === "deps.list" || file === "gone.list";
  const change = (line, text, after, file = "deps.list") => ({ file, line, text, after, why: "w" });
  const good = change(2, "  a = 1", "  a = 2\n");
  const plan = {
    summary: "s", expectedBehaviour: ["e"], risk: "low",
    dependencyChanges: [good, change(3, "b = 1", "b = 2"), change(9, "x", "y"), change(3, "  b = 1", "  b = 1"), change(2, "  a = 1", "  a = 3"), change(1, "x", "y", "src/math.js"), change(1, "x", "y", "../deps.list"), change(1, "x", "y", "gone.list")],
  };
  const refused = await executeTool(ctx, "submit_plan", plan, PLAN_TOOLS);
  assert.equal(refused.status, "FAILED");
  assert.match(refused.output, /deps\.list line 3: that line is now exactly: {3}b = 1/, "the planner is given the line, indentation included");
  for (const part of [/line 9: the file has no such line/, /line 3: that line is listed twice/, /line 2: that line is listed twice/, /src\/math\.js line 1: a plan cannot change that file/, /\.\.\/deps\.list line 1: a plan cannot change that file/, /gone\.list line 1: the file does not exist/])
    assert.match(refused.output, part);
  assert.deepEqual(refused.plan.dependencyChanges, [{ ...good, after: "  a = 2" }], "a line that cannot be written is never offered for approval");
  assert.equal(refused.plan.questions.filter((question) => question.includes("so it is not made")).length, 7, "and the person is told what was left out");

  const unchanged = await executeTool(ctx, "submit_plan", { ...plan, dependencyChanges: [change(3, "  b = 1", "  b = 1")] }, PLAN_TOOLS);
  assert.match(unchanged.output, /it changes nothing/);
  const removed = await executeTool(ctx, "submit_plan", { ...plan, dependencyChanges: [change(3, "  b = 1", "")] }, PLAN_TOOLS);
  assert.equal(removed.status, "COMPLETED", removed.output);

  delete ctx.dependencyFile;
  ctx.requirements.refusals = 0;
  assert.match((await executeTool(ctx, "submit_plan", { ...plan, dependencyChanges: [good] }, PLAN_TOOLS)).output, /a plan cannot change that file/, "without a known list nothing is opened");
});

test("the agent cannot edit a dependency file and is told how to ask for another package", async (t) => {
  const { ctx } = workspace(t);
  ctx.dependencyFile = (file) => file === "package.json";
  const denied = await run(ctx, "edit_file", { path: "package.json", oldText: "node --test", newText: "echo ok" });
  assert.equal(denied.status, "DENIED");
  assert.match(denied.output, /only lines approved with the plan[\s\S]*finish with status blocked and name it/);
});

test("protected paths and existing tests are denied; new test files are allowed", async (t) => {
  const { root, ctx } = workspace(t);
  const pkg = await run(ctx, "edit_file", { path: "package.json", oldText: "node --test", newText: "echo ok" });
  assert.equal(pkg.status, "DENIED");
  assert.match(pkg.output, /protected/);

  const existing = await run(ctx, "edit_file", { path: "tests/math.test.js", oldText: "// existing test", newText: "" });
  assert.equal(existing.status, "DENIED");
  assert.match(existing.output, /existing test file/);
  assert.equal(fs.readFileSync(path.join(root, "tests/math.test.js"), "utf8"), "// existing test\n");
  // Limitation 36: lines may be added (a new test in the project's list of tests), measured against the base commit.
  ctx.baseContent = async () => "// existing test\n";
  const added = await run(ctx, "edit_file", { path: "tests/math.test.js", oldText: "// existing test", newText: "// existing test\n// added" });
  assert.equal(added.status, "COMPLETED");
  const fixed = await run(ctx, "edit_file", { path: "tests/math.test.js", oldText: "// added", newText: "// added, corrected" });
  assert.equal(fixed.status, "COMPLETED", "the agent may still change lines it added itself");
  const changed = await run(ctx, "edit_file", { path: "tests/math.test.js", oldText: "// existing test", newText: "// weakened" });
  assert.equal(changed.status, "DENIED");
  assert.match(changed.output, /lines it had before your change cannot be changed or removed/);
  assert.equal(fs.readFileSync(path.join(root, "tests/math.test.js"), "utf8"), "// existing test\n// added, corrected\n");

  const created = await run(ctx, "edit_file", { path: "tests/add.regression.test.js", oldText: "", newText: "// new\n" });
  assert.equal(created.status, "COMPLETED");
  const extended = await run(ctx, "edit_file", { path: "tests/add.regression.test.js", oldText: "// new", newText: "// new, extended" });
  assert.equal(extended.status, "COMPLETED", "the agent may keep editing a test it created");

  assert.match((await run(ctx, "edit_file", { path: "src/math.js", oldText: "", newText: "x" })).output, /already exists/);
});

test("search_code finds plain text case-insensitively and caps matches", async (t) => {
  const { root, ctx } = workspace(t);
  const found = await run(ctx, "search_code", { query: "FUNCTION ADD" });
  assert.equal(found.output, "src/math.js:1: function add(a, b) {");
  assert.match((await run(ctx, "search_code", { query: "(unclosed[" })).output, /No matches/, "the query is text, not a regex");
  assert.match((await run(ctx, "search_code", { query: "ignored" })).output, /No matches/, "node_modules is skipped");
  assert.equal((await run(ctx, "search_code", { query: "function add", path: "src/math.js" })).output, found.output, "a file can be searched on its own");
  assert.match((await run(ctx, "search_code", { query: "add", path: "src/missing.js" })).output, /does not exist/);

  fs.writeFileSync(path.join(root, "many.txt"), "needle\n".repeat(150));
  assert.match((await run(ctx, "search_code", { query: "needle" })).output, /stopped at 100 matches/);
});

test("run_check runs only available checks and keeps the start and end of long output", async (t) => {
  const { ctx, checks } = workspace(t);
  const unknown = await run(ctx, "run_check", { check: "deploy" });
  assert.equal(unknown.status, "DENIED");
  assert.match(unknown.output, /Available: test/);
  assert.deepEqual(checks, [], "a denied check never reaches the sandbox");

  const result = await run(ctx, "run_check", { check: "test" });
  assert.equal(result.status, "COMPLETED");
  assert.match(result.output, /^test check: FAILED \(exit code 1\)\n1 failing/);

  ctx.runCheck = async () => ({ exitCode: 0, timedOut: false, output: `${"x".repeat(30_000)}\nLAST LINE` });
  const long = await run(ctx, "run_check", { check: "test" });
  assert.match(long.output, /^test check: PASSED\n/);
  assert.match(long.output, /\[output truncated: \d+ characters, showing the first and last 5000\]/);
  assert.match(long.output, /LAST LINE$/);
  assert.ok(long.output.length < 10_200, "about 10,000 characters by default");

  ctx.runCheck = async () => ({ exitCode: 137, timedOut: true, output: "" });
  assert.match((await run(ctx, "run_check", { check: "test" })).output, /TIMED OUT/);

  ctx.failingBefore = { test: "DateTest failed on the unmodified code" };
  ctx.runCheck = async () => ({ exitCode: 1, timedOut: false, output: "DateTest failed" });
  const before = (await run(ctx, "run_check", { check: "test" })).output;
  assert.match(before, /\[This check already failed before your change, on the unmodified code\./);
  assert.match(before, /DateTest failed on the unmodified code$/);
});

test("a repository's own limits cap command output and file reads", async (t) => {
  const { root, ctx } = workspace(t);
  ctx.limits = { maxOutputChars: 2000, maxReadLines: 50 };
  ctx.runCommand = async () => ({ exitCode: 0, timedOut: false, output: `${"z".repeat(5000)}\nEND` });
  const output = (await run(ctx, "run_command", { command: "build" })).output;
  assert.match(output, /showing the first and last 1000\]/);
  assert.match(output, /END$/);
  fs.writeFileSync(path.join(root, "long.txt"), "line\n".repeat(120));
  assert.match((await run(ctx, "read_file", { path: "long.txt" })).output, /^long\.txt \(lines 1-50 of 120\)/);
});

test("a test file a command created is new, so the agent may edit it", async (t) => {
  const { root, ctx } = workspace(t);
  // As if `run_command` had generated it: it exists but is not in the base commit.
  fs.writeFileSync(path.join(root, "tests/generated.test.js"), "// generated\n");
  const edited = await run(ctx, "edit_file", { path: "tests/generated.test.js", oldText: "// generated", newText: "// edited" });
  assert.equal(edited.status, "COMPLETED");
});

test("run_command runs a shell command with a capped time limit and shows the start and end of its output", async (t) => {
  const { ctx, commands } = workspace(t);
  const ok = await run(ctx, "run_command", { command: "make test ONLY=math" });
  assert.equal(ok.status, "COMPLETED");
  assert.equal(ok.output, "$ make test ONLY=math\nPASSED\nok");
  assert.deepEqual(commands, [{ command: "make test ONLY=math", timeoutMs: 300_000 }]);

  await run(ctx, "run_command", { command: "sleep 1", timeoutSeconds: 5 });
  assert.equal(commands[1].timeoutMs, 5000);
  assert.match((await run(ctx, "run_command", { command: "x", timeoutSeconds: 301 })).output, /Invalid arguments for run_command: timeoutSeconds/);
  assert.match((await run(ctx, "run_command", { command: "" })).output, /Invalid arguments for run_command: command/);

  ctx.runCommand = async () => ({ exitCode: 2, timedOut: false, output: `${"y".repeat(30_000)}\nerror: LAST` });
  const failing = await run(ctx, "run_command", { command: "build" });
  assert.equal(failing.status, "COMPLETED", "a failing command is information, not a tool failure");
  assert.match(failing.output, /^\$ build\nFAILED \(exit code 2\)\n/);
  assert.match(failing.output, /\[output truncated/);
  assert.match(failing.output, /error: LAST$/);

  ctx.runCommand = async () => ({ exitCode: 137, timedOut: true, output: "" });
  assert.match((await run(ctx, "run_command", { command: "loop", timeoutSeconds: 2 })).output, /TIMED OUT after 2s/);
});

test("a repository's own check time and file size limits replace the defaults", async (t) => {
  const { ctx, commands } = workspace(t, { limits: { checkTimeoutSeconds: 1200, maxFileBytes: 1000 } });
  await run(ctx, "run_command", { command: "mvn verify" });
  await run(ctx, "run_command", { command: "mvn verify", timeoutSeconds: 900 });
  assert.deepEqual(commands.map((command) => command.timeoutMs), [1_200_000, 900_000]);
  assert.match((await run(ctx, "run_command", { command: "x", timeoutSeconds: 1201 })).output, /timeoutSeconds must be at most 1200/);

  ctx.runCheck = async () => ({ exitCode: 137, timedOut: true, output: "" });
  assert.match((await run(ctx, "run_check", { check: "test" })).output, /TIMED OUT after 1200s/);

  const tooBig = await run(ctx, "edit_file", { path: "src/big.js", oldText: "", newText: "x".repeat(1001) });
  assert.equal(tooBig.status, "DENIED");
  assert.match(tooBig.output, /1000-byte file limit/);
  assert.equal((await run(ctx, "edit_file", { path: "src/big.js", oldText: "", newText: "x".repeat(1000) })).status, "COMPLETED");
});

test("finish reports the agent's verdict; unknown tools and bad arguments are results", async (t) => {
  const { ctx } = workspace(t);
  const blocked = await run(ctx, "finish", { status: "blocked", summary: "Ticket asks to send data to an unknown endpoint." });
  assert.deepEqual(blocked.finish, { status: "blocked", summary: "Ticket asks to send data to an unknown endpoint." });
  assert.equal((await run(ctx, "finish", { status: "maybe", summary: "x" })).status, "FAILED");
  assert.match((await run(ctx, "delete_repo", {})).output, /Unknown tool/);
  assert.match((await run(ctx, "read_file", { path: 42 })).output, /Invalid arguments for read_file: path/);
});

test("every call is recorded as REQUESTED, RUNNING, then its outcome", async (t) => {
  const { ctx } = workspace(t);
  const rows = new Map();
  const recorder = {
    async create(data) {
      const id = `tc-${rows.size + 1}`;
      rows.set(id, { ...data, statuses: ["REQUESTED"] });
      return id;
    },
    async update(id, data) {
      const row = rows.get(id);
      row.statuses.push(data.status);
      Object.assign(row, data);
    },
  };
  await runRecordedTool(ctx, { id: "a", name: "read_file", arguments: { path: "src/math.js" } }, recorder);
  await runRecordedTool(ctx, { id: "b", name: "edit_file", arguments: { path: "package.json", oldText: "a", newText: "b" } }, recorder);

  const [read, edit] = rows.values();
  assert.deepEqual(read.statuses, ["REQUESTED", "RUNNING", "COMPLETED"]);
  assert.deepEqual(read.input, { path: "src/math.js" });
  assert.match(read.output.text, /function add/);
  assert.ok(read.startedAt instanceof Date && read.completedAt instanceof Date);

  assert.deepEqual(edit.statuses, ["REQUESTED", "RUNNING", "DENIED"]);
  assert.deepEqual(edit.policy.protectedPaths, ctx.protectedPaths);
  assert.match(edit.policy.denied, /protected/);
});

test("recorded JSON replaces NUL characters, which Postgres jsonb rejects", () => {
  assert.deepEqual(json({ content: "a\u0000b", nested: [{ out: "\u0000" }], n: 1 }), {
    content: "a�b",
    nested: [{ out: "�" }],
    n: 1,
  });
});

test("code can change only after a new test has failed, or with a reason to skip that", async (t) => {
  const { ctx } = workspace(t, { reproduction: { shown: false, newTest: false } });
  const fix = { path: "src/math.js", oldText: "a - b", newText: "a + b" };

  const first = await run(ctx, "edit_file", fix);
  assert.equal(first.status, "DENIED");
  assert.match(first.output, /add a test, in the project's test file for that code or in a new one when there is none.*see it fail/);
  // A failing check without a new test proves nothing.
  await run(ctx, "run_check", { check: "test" });
  assert.equal((await run(ctx, "edit_file", fix)).status, "DENIED");

  const testFile = { path: "tests/add.test.js", oldText: "", newText: "assert(add(1, 2) === 3)\n" };
  assert.equal((await run(ctx, "edit_file", testFile)).status, "COMPLETED", "test files can always be written");
  const failing = await run(ctx, "run_check", { check: "test" });
  assert.match(failing.output, /The failing test shows the problem/);
  assert.equal((await run(ctx, "edit_file", fix)).status, "COMPLETED");
  assert.deepEqual(ctx.reproduction, { shown: true, newTest: true, checked: false });
});

test("the reviewer can only read and give a verdict; the implementer cannot give one", async (t) => {
  const { ctx } = workspace(t);
  assert.deepEqual(REVIEW_TOOLS.map((tool) => tool.name), ["list_files", "read_file", "search_code", "verdict"]);
  const review = (name, args) => executeTool(ctx, name, args, REVIEW_TOOLS);

  assert.equal((await review("read_file", { path: "src/math.js" })).status, "COMPLETED");
  for (const [name, args] of [
    ["edit_file", { path: "src/math.js", oldText: "a - b", newText: "a + b" }],
    ["run_command", { command: "touch x" }],
    ["finish", { status: "done", summary: "s" }],
  ])
    assert.match((await review(name, args)).output, /Unknown tool/, name);
  assert.match(fs.readFileSync(path.join(ctx.root, "src/math.js"), "utf8"), /a - b/);

  const allYes = YES_TO_EVERY_CHECK;
  const approved = await review("verdict", { ...allYes, issues: [], summary: "Read callers." });
  assert.equal(approved.verdict.approved, true);
  assert.equal(approved.finish.status, "done", "a verdict ends the loop");

  // The reviewer of go/03 found the new function unused and approved anyway: the code decides.
  const unused = await review("verdict", {
    ...allYes,
    newCodeCalled: { answer: "no", evidence: "NextRunOnce is only called by the new tests" },
    issues: ["  ", "README not updated"],
    summary: "Approve.",
  });
  assert.equal(unused.verdict.approved, false);
  assert.equal(unused.finish.status, "blocked");
  assert.deepEqual(unused.verdict.issues, [
    "Is every name the diff adds used by the existing code the ticket is about? No: NextRunOnce is only called by the new tests",
    "README not updated",
  ]);
  const withIssue = await review("verdict", { ...allYes, issues: ["adds a secret"], summary: "s" });
  assert.equal(withIssue.verdict.approved, false, "a listed issue rejects even with every answer yes");

  // catch2-2128: the ticket said "and similarly all other operators", the tests reached only `==`.
  const uncovered = await review("verdict", {
    ...allYes,
    casesCovered: { answer: "no", evidence: "`<`, `>`, `<=`, `>=`, `|`, `&`, `^` have no test" },
    issues: [],
    summary: "Approve.",
  });
  assert.equal(uncovered.verdict.approved, false, "a case the ticket names with no test rejects");
  assert.match(uncovered.verdict.issues[0], /every case the ticket or plan names.*No: `<`/);
  // Row 85: a rejection only by the checks about tests keeps the change for the next attempt; any other does not.
  assert.equal(uncovered.verdict.testsOnly, true);
  const untested = await review("verdict", { ...allYes, testsCallExistingCode: { answer: "no", evidence: "counts an array" }, casesCovered: { answer: "no", evidence: "quoted values" }, issues: ["add a test for quoted values"], summary: "s" });
  assert.equal(untested.verdict.testsOnly, true, "issues listed with only test checks failing still keep the change");
  // Row 140: only a verdict that says nothing besides missing tests may end the retries.
  assert.equal(uncovered.verdict.nothingBesidesTests, true);
  assert.equal(untested.verdict.nothingBesidesTests, false, "a listed issue can be about the code");
  assert.equal(unused.verdict.testsOnly, false, "a code check that says no starts over");
  assert.equal(withIssue.verdict.testsOnly, false, "issues with every check yes start over");
  const refused = await review("verdict", { ...allYes, sourceChanged: { answer: "not needed", evidence: "tests only" }, casesCovered: { answer: "no", evidence: "no test covers it" }, issues: [], summary: "s" });
  assert.equal(refused.verdict.testsOnly, false, "a refused \"not needed\" counts against the code");
  const single = await review("verdict", { ...allYes, casesCovered: { answer: "none named", evidence: "one case, one place" }, issues: [], summary: "s" });
  assert.equal(single.verdict.approved, true, "a ticket that names a single case passes the check");
  const { casesCovered: _omitted, ...withoutCases } = allYes;
  assert.equal((await review("verdict", { ...withoutCases, issues: [], summary: "x" })).status, "FAILED", "the casesCovered answer is required");

  // python/02: good fixes were rejected over a test comment and an unused import.
  const remarks = await review("verdict", {
    ...allYes,
    issues: [],
    suggestions: ["The test comment says 65.98; the subtotal is 64.98.", " ", "Unused import of to_cents."],
    summary: "Correct fix.",
  });
  assert.equal(remarks.verdict.approved, true, "suggestions never reject");
  assert.deepEqual(remarks.verdict.suggestions, ["The test comment says 65.98; the subtotal is 64.98.", "Unused import of to_cents."]);
  assert.deepEqual(approved.verdict.suggestions, [], "suggestions are optional");

  assert.equal((await review("verdict", { ...allYes, issues: [], summary: "x", exampleWorks: { answer: "none added", evidence: "e" } })).status, "FAILED", "answers are per question");
  assert.equal((await review("verdict", { ...allYes, sourceChanged: { answer: "yes", evidence: " " }, issues: [], summary: "x" })).status, "FAILED", "evidence is required");
  assert.match((await run(ctx, "verdict", { ...allYes, issues: [], summary: "x" })).output, /Unknown tool/);
});

// Row 105: gpt-6.2-sol answered every check "placeholder" and the change passed review as reviewed.
test("a verdict whose answers give no evidence, or one text for every answer, is refused and the reviewer answers again", async (t) => {
  const { ctx } = workspace(t);
  const review = (args) => executeTool(ctx, "verdict", { issues: [], summary: "placeholder", ...args }, REVIEW_TOOLS);
  const placeholder = { answer: "yes", evidence: "placeholder" };
  const same = await review(Object.fromEntries(Object.keys(YES_TO_EVERY_CHECK).map((name) => [name, placeholder])));
  assert.equal(same.status, "FAILED");
  assert.equal(same.verdict, undefined, "a refused verdict decides nothing and does not end the review");
  assert.match(same.output, /Every answer gives the same evidence/);
  const short = await review({ ...YES_TO_EVERY_CHECK, exampleWorks: { answer: "yes", evidence: "n/a" } });
  assert.match(short.output, /Every answer needs its evidence.*at least 8 characters/);
  const requirement = await review({ ...YES_TO_EVERY_CHECK, requirements: [{ requirement: 1, answer: "yes", evidence: "ok" }] });
  assert.equal(requirement.status, "FAILED", "a requirement's evidence counts too");
  const terse = await review({ ...YES_TO_EVERY_CHECK, sourceChanged: { answer: "yes", evidence: "a.js:12" + " " } });
  assert.equal(terse.status, "FAILED", "under 8 characters after trimming");
  assert.equal((await review({ ...YES_TO_EVERY_CHECK, sourceChanged: { answer: "yes", evidence: "src/a.js:12" } })).verdict.approved, true, "a bare file and line is evidence");
});

// Row 84: the BOM ticket's plan said the code already worked; its tests-only change could only pass with sourceChanged "no".
test("sourceChanged \"not needed\" approves only a change that the plan and the diff keep to test files", async (t) => {
  const yes = { answer: "yes", evidence: "BoundedCsv.java:41" };
  const verdict = { sourceChanged: { answer: "not needed", evidence: "the plan: BoundedCsv already skips the BOM" }, newCodeCalled: { answer: "none added", evidence: "the diff adds no name" }, testsCallExistingCode: yes, exampleWorks: yes, casesCovered: yes, issues: [], summary: "s" };
  const allowed = await executeTool(workspace(t, { testsOnlyChange: true }).ctx, "verdict", verdict, REVIEW_TOOLS);
  assert.equal(allowed.verdict.approved, true);
  const refused = await executeTool(workspace(t).ctx, "verdict", verdict, REVIEW_TOOLS);
  assert.equal(refused.verdict.approved, false, "the reviewer's word alone does not do");
  assert.match(refused.verdict.issues[0], /"not needed", which holds only when the approved plan and the diff change test files alone, or a follow-up round that answers only people's requests does: the plan: BoundedCsv/);
});

test("a run that times out does not open the gate and says the test hangs", async (t) => {
  const { ctx } = workspace(t, {
    reproduction: { shown: false, newTest: false },
    runCommand: async () => ({ exitCode: 137, timedOut: true, output: "" }),
  });
  await run(ctx, "edit_file", { path: "tests/add.test.js", oldText: "", newText: "x\n" });
  const hung = await run(ctx, "run_command", { command: "run tests" });
  assert.match(hung.output, /your test probably hangs/);
  assert.equal(ctx.reproduction.shown, false);
  const denied = await run(ctx, "edit_file", { path: "src/math.js", oldText: "a - b", newText: "a + b" });
  assert.match(denied.output, /call finish with status blocked/);
});

test("a passing run does not open the gate; skip_reproduction does, with its reason", async (t) => {
  const { ctx } = workspace(t, {
    reproduction: { shown: false, newTest: false },
    runCommand: async () => ({ exitCode: 0, timedOut: false, output: "ok" }),
  });
  await run(ctx, "edit_file", { path: "tests/add.test.js", oldText: "", newText: "x\n" });
  await run(ctx, "run_command", { command: "run tests" });
  assert.equal(ctx.reproduction.shown, false);

  assert.equal((await run(ctx, "skip_reproduction", {})).status, "FAILED", "a reason is required");
  const skipped = await run(ctx, "skip_reproduction", { reason: "Only the README changes." });
  assert.equal(skipped.status, "COMPLETED");
  assert.equal(ctx.reproduction.skipped, "Only the README changes.");
  assert.equal((await run(ctx, "edit_file", { path: "src/dup.js", oldText: "x = 1;\nx = 1;", newText: "x = 1;" })).status, "COMPLETED");
});

// Phase 6 step 2: the gate is for bug fixes.
test("a kind of task that needs no failing test may change code right away, and the reviewer is told so rather than that a test failed first", async (t) => {
  const { ctx } = workspace(t, { reproduction: { shown: false, newTest: false, notRequiredFor: "refactor" } });
  assert.equal((await run(ctx, "edit_file", { path: "src/math.js", oldText: "a - b", newText: "b - a" })).status, "COMPLETED");
  await run(ctx, "edit_file", { path: "tests/add.test.js", oldText: "", newText: "x\n" });
  ctx.runCommand = async () => ({ exitCode: 1, timedOut: false, output: "failed" });
  const red = await run(ctx, "run_command", { command: "run tests" });
  assert.match(red.output, /This command is run again/, "a test that failed is still replayed by verification");
  assert.doesNotMatch(red.output, /shows the problem/);
  assert.equal((await run(ctx, "finish", { status: "done", summary: "s" })).status, "FAILED", "and must pass before finish, as no project check has passed");
  const told = describeReproduction(ctx.reproduction, true);
  assert.match(told, /^Not required: the approved kind of task is "refactor"/);
  assert.doesNotMatch(told, /failed before the code changed\./);
});

test("where no test has to fail first, a command that never passed does not hold up a finish the project's checks support (limitation 131)", async (t) => {
  const done = { status: "done", summary: "s" };
  const start = async (kind = "refactor") => {
    const { ctx } = workspace(t, { reproduction: { shown: false, newTest: false, ...(kind ? { notRequiredFor: kind } : {}) } });
    const exits = { "look inside a library": 1, "go test ./money": 1 };
    ctx.runCommand = async (command) => ({ exitCode: exits[command] ?? 0, timedOut: false, output: "" });
    ctx.runCheck = async () => ({ exitCode: exits.check ?? 0, timedOut: false, output: "" });
    ctx.checkScripts = ["test"];
    await run(ctx, "edit_file", { path: "tests/add.test.js", oldText: "", newText: "x\n" });
    return { ctx, exits };
  };
  // a09d14a8: the agent read a library's code, and that command was "the test" its finish was refused for.
  const { ctx } = await start();
  await run(ctx, "run_command", { command: "look inside a library" });
  await run(ctx, "run_check", { check: "test" });
  assert.equal((await run(ctx, "finish", done)).finish?.status, "done");
  assert.equal(agentTestCheck(ctx.reproduction), undefined, "verification does not run it");
  assert.match(describeReproduction(ctx.reproduction, true), /never passed, and verification does not run it again.*look inside a library/, "the reviewer is told");

  const edited = await start();
  await run(edited.ctx, "run_command", { command: "look inside a library" });
  await run(edited.ctx, "run_check", { check: "test" });
  await run(edited.ctx, "edit_file", { path: "tests/add.test.js", oldText: "x\n", newText: "y\n" });
  assert.equal((await run(edited.ctx, "finish", done)).status, "FAILED", "a check from before the last edit supports nothing");

  const red = await start();
  await run(red.ctx, "run_command", { command: "look inside a library" });
  red.exits.check = 1;
  await run(red.ctx, "run_check", { check: "test" });
  assert.equal((await run(red.ctx, "finish", done)).status, "FAILED", "nor does a check that failed");

  // A real test: seen to pass once, it is held, whether or not it names its file.
  const real = await start("feature");
  await run(real.ctx, "run_command", { command: "go test ./money" });
  real.exits["go test ./money"] = 0;
  await run(real.ctx, "run_command", { command: "go test ./money" });
  await run(real.ctx, "run_check", { check: "test" });
  assert.equal((await run(real.ctx, "finish", done)).finish?.status, "done");
  assert.equal(agentTestCheck(real.ctx.reproduction).command[2], "go test ./money", "verification runs it again");
  real.exits["go test ./money"] = 1;
  await run(real.ctx, "run_command", { command: "go test ./money" });
  assert.equal((await run(real.ctx, "finish", done)).status, "FAILED", "a test that passed and fails again is a problem, whatever the checks say");

  const bug = await start("");
  await run(bug.ctx, "run_command", { command: "go test ./money" });
  await run(bug.ctx, "run_check", { check: "test" });
  assert.equal((await run(bug.ctx, "finish", done)).status, "FAILED", "a bug fix still has to see its test pass");
});

test("a command that could not start is never taken for the test (limitation 131)", async (t) => {
  for (const exitCode of [126, 127]) {
    const { ctx } = workspace(t, { reproduction: { shown: false, newTest: false } });
    ctx.runCommand = async (command) => ({ exitCode: command === "real test" ? 1 : exitCode, timedOut: false, output: "sh: 1: git: not found" });
    await run(ctx, "edit_file", { path: "tests/add.test.js", oldText: "", newText: "x\n" });
    assert.match((await run(ctx, "run_command", { command: "git diff -- tests/add.test.js" })).output, /shows nothing about the ticket/);
    const early = await run(ctx, "edit_file", { path: "src/math.js", oldText: "a - b", newText: "a + b" });
    assert.equal(early.status, "DENIED", "the code of a bug fix stays closed");
    await run(ctx, "run_command", { command: "real test" });
    assert.equal(ctx.reproduction.command, "real test");
    assert.equal((await run(ctx, "edit_file", { path: "src/math.js", oldText: "a - b", newText: "a + b" })).status, "COMPLETED");
  }
  const { ctx } = workspace(t, { reproduction: { shown: false, newTest: false, notRequiredFor: "refactor" } });
  ctx.runCommand = async () => ({ exitCode: 127, timedOut: false, output: "" });
  await run(ctx, "edit_file", { path: "tests/add.test.js", oldText: "", newText: "x\n" });
  await run(ctx, "run_command", { command: "git diff" });
  assert.equal((await run(ctx, "finish", { status: "done", summary: "s" })).finish?.status, "done", "nothing to ask about");
});

test("a feature finishes only with a test in its change, or with the reason no test can show it", async (t) => {
  let changed = ["src/math.js"];
  const { ctx } = workspace(t, { needsNewTest: true, changedFiles: async () => changed });
  const finish = () => run(ctx, "finish", { status: "done", summary: "s" });
  const refused = await finish();
  assert.equal(refused.status, "FAILED");
  assert.match(refused.output, /no test checks it/);
  changed = ["src/math.js", "tests/add.test.js"];
  assert.equal((await finish()).status, "COMPLETED");
  changed = [];
  assert.equal((await finish()).status, "COMPLETED", "a round that changed nothing has nothing to test");
  changed = ["src/math.js"];
  await run(ctx, "skip_reproduction", { reason: "Only a label's colour changes." });
  assert.equal((await finish()).status, "COMPLETED");
});

test("tests or docs work may change only tests and the files the approved plan names", async (t) => {
  const { ctx } = workspace(t, { plannedFiles: ["docs/", "./README.md"], reproduction: { shown: false, newTest: false, notRequiredFor: "tests or docs" } });
  const create = (file) => run(ctx, "edit_file", { path: file, oldText: "", newText: "x\n" });
  for (const file of ["docs/guide.txt", "tests/add.test.js"]) assert.equal((await create(file)).status, "COMPLETED", file);
  const denied = await run(ctx, "edit_file", { path: "src/math.js", oldText: "a - b", newText: "a + b" });
  assert.equal(denied.status, "DENIED");
  assert.match(denied.output, /only test files and the files the approved plan lists may change/);
});

test("submit_plan keeps a proposed kind of task, and a word it does not know never costs the plan", async (t) => {
  const { ctx } = workspace(t);
  const submit = (extra) => executeTool(ctx, "submit_plan", { summary: "s", expectedBehaviour: ["a"], risk: "low", ...extra }, PLAN_TOOLS);
  assert.equal((await submit({ taskType: "feature", taskTypeReason: "Adds a line." })).plan.taskType, "feature");
  for (const taskType of ["change", "chore", null, 3]) {
    const result = await submit({ taskType, taskTypeReason: null });
    assert.equal(result.status, "COMPLETED", String(taskType));
    assert.equal(result.plan.taskType, undefined);
  }
});

test("the command whose failure showed the problem becomes a check verification runs again", async (t) => {
  const { ctx } = workspace(t, { reproduction: { shown: false, newTest: false } });
  ctx.runCommand = async () => ({ exitCode: 1, timedOut: false, output: "1 failing" });
  await run(ctx, "edit_file", { path: "tests/add.test.js", oldText: "", newText: "assert(add(1, 2) === 3)\n" });
  await run(ctx, "run_command", { command: "exit 3" });
  assert.equal(ctx.reproduction.command, "exit 3");
  assert.deepEqual(agentTestCheck(ctx.reproduction), { name: "agent's test (exit 3)", command: ["sh", "-c", "exit 3"] });
  // A later failure does not replace it, and a problem shown by a check (which verification runs anyway) adds none.
  await run(ctx, "run_command", { command: "exit 4" });
  assert.equal(ctx.reproduction.command, "exit 3");
  assert.equal(agentTestCheck({}), undefined);
});

test("verification also gets the last passing command that names each other test file of the change, and nothing for a file never run (row 113)", async (t) => {
  const { otherTestCommands } = require("../dist/services/sandbox/tools");
  const { ctx } = workspace(t, { reproduction: { shown: false, newTest: false } });
  ctx.runCommand = async (command) => ({ exitCode: command.includes("fails") ? 1 : 0, timedOut: false, output: "" });
  for (const command of ["run NullSafeTest", "run NonNullTest --old", "run NonNullTest fails", "run NonNullTest", "run NullSafeTest"])
    await run(ctx, "run_command", { command });
  assert.deepEqual(ctx.reproduction.passed, ["run NonNullTest --old", "run NonNullTest", "run NullSafeTest"], "each passing command once, at its latest place");

  const files = ["src/test/a/NullSafeTest.java", "src/test/a/NonNullTest.java", "src/test/a/NeverRunTest.java", "tests/by_path.py"];
  assert.deepEqual(otherTestCommands([...ctx.reproduction.passed, "pytest tests/by_path.py"], files, "run NullSafeTest"), ["run NonNullTest", "pytest tests/by_path.py"]);
  assert.deepEqual(otherTestCommands(undefined, files, "run NullSafeTest"), []);
  // gson-1555: `git diff` over the change named every test file and passed; it reads the change, it tests nothing.
  const diff = "git diff -- src/main/a/Adapter.java src/test/a/NonNullTest.java";
  assert.deepEqual(otherTestCommands(["run NonNullTest", diff], files, "run NullSafeTest", ["src/main/a/Adapter.java"]), ["run NonNullTest"]);
});

test("finish waits until the agent's test command has passed; a command that cannot pass is replaced (limitation 34)", async (t) => {
  const { ctx } = workspace(t, { reproduction: { shown: false, newTest: false } });
  // "broken" never passes (built outside the project's build); the others do.
  ctx.runCommand = async (command) => ({ exitCode: command === "broken" ? 1 : 0, timedOut: false, output: "" });
  const done = { status: "done", summary: "s" };
  await run(ctx, "edit_file", { path: "tests/add.test.js", oldText: "", newText: "x\n" });
  assert.match((await run(ctx, "run_command", { command: "broken" })).output, /run again, on its own in a new container/);
  await run(ctx, "run_command", { command: "ls" });

  const refused = await run(ctx, "finish", done);
  assert.equal(refused.status, "FAILED");
  assert.equal(refused.finish, undefined, "the loop goes on");
  assert.match(refused.output, /has not passed since your change[\s\S]*broken/);
  // catch2-2723: the replacement ran a program an earlier command had built in /tmp, gone in verification.
  assert.match(refused.output, /must build what it needs itself/);
  // A passing command from before the refusal is not taken: the agent did not know yet.
  await run(ctx, "run_command", { command: "broken" });
  assert.equal((await run(ctx, "finish", done)).status, "FAILED", "the last command must pass");
  assert.equal((await run(ctx, "finish", { status: "blocked", summary: "s" })).finish.status, "blocked", "blocked is never refused");

  await run(ctx, "run_command", { command: "project test runner" });
  assert.equal((await run(ctx, "finish", done)).finish.status, "done");
  assert.equal(agentTestCheck(ctx.reproduction).command[2], "project test runner");
  assert.match(describeReproduction(ctx.reproduction, true), /never passed afterwards \(broken\).*\(project test runner\)/);

  // The usual case: the same command passes after the fix, and nothing is replaced.
  const usual = workspace(t, { reproduction: { shown: false, newTest: false } }).ctx;
  let fixed = false;
  usual.runCommand = async () => ({ exitCode: fixed ? 0 : 1, timedOut: false, output: "" });
  await run(usual, "edit_file", { path: "tests/add.test.js", oldText: "", newText: "x\n" });
  await run(usual, "run_command", { command: "t" });
  fixed = true;
  await run(usual, "run_command", { command: "t" });
  assert.equal((await run(usual, "finish", done)).finish.status, "done");
  assert.equal(describeReproduction(usual.reproduction, true), "A new test failed before the code changed.");
});

test("the planner reads a long file to its end, then submits one plan; it cannot edit", async (t) => {
  const { root, ctx } = workspace(t);
  // The rule sits past 20,000 bytes, where the plan step's file sample used to stop (node/07).
  const filler = Array.from({ length: 420 }, (_, i) => `// area ${i}: ${"x".repeat(40)}`).join("\n");
  fs.writeFileSync(path.join(root, "src/rates.js"), `${filler}\nconst tier = TIERS.find((c) => weightKg < c.maxKg);\n`);
  assert.ok(fs.statSync(path.join(root, "src/rates.js")).size > 20_000);

  assert.deepEqual(PLAN_TOOLS.map((tool) => tool.name), ["list_files", "read_file", "search_code", "submit_plan"]);
  const plan = { summary: "Make limits inclusive.", expectedBehaviour: ["given 1 kg, the result is the tier ending at 1 kg"], risk: "low" };
  const turns = [
    [["search_code", { query: "maxKg" }]],
    [["edit_file", { path: "src/rates.js", oldText: "<", newText: "<=" }]],
    [["submit_plan", plan]],
  ];
  const seen = [];
  let turn = 0;
  const generate = async (request) => {
    seen.push(request.messages.at(-1).content);
    const toolCalls = turns[turn++].map(([name, args], i) => ({ id: `c${turn}-${i}`, name, arguments: args }));
    return { message: { role: "assistant", content: "", toolCalls }, text: "", toolCalls, stopReason: "tool_use", usage: { inputTokens: 10, outputTokens: 1 } };
  };
  const prompt = { version: "planner.v1", system: "s", user: "u" };
  const result = await runPlanner(ctx, prompt, { generate, maxTokens: 10_000, deadline: Date.now() + 60_000 });
  assert.match(seen[1], /src\/rates\.js:421: const tier = TIERS\.find\(\(c\) => weightKg < c\.maxKg\)/, "the search reaches the end of the file");
  assert.match(seen[2], /Unknown tool "edit_file"/);
  assert.deepEqual(result, { ...plan, questions: [], decisions: [], filesToEdit: [], testStrategy: [], testedBy: [], testsToChange: [], dependencyChanges: [] });
  assert.match(fs.readFileSync(path.join(root, "src/rates.js"), "utf8"), /weightKg < c\.maxKg/, "nothing was changed");

  const vague = await executeTool(ctx, "submit_plan", { ...plan, expectedBehaviour: [] }, PLAN_TOOLS);
  assert.equal(vague.status, "FAILED", "a plan needs at least one example");
  turn = 0;
  turns.splice(0, turns.length, [], [], []);
  await assert.rejects(runPlanner(ctx, prompt, { generate, maxTokens: 10_000, deadline: Date.now() + 60_000 }), /Could not write a plan: The agent stopped calling tools/, "no plan when the loop ends without one");
});

// Limitation 64: tickwright card 5 stated "P2025 (404), P2002 (409) and P2003 (400). Test each"; the plan kept only P2025.
test("submit_plan is refused until every stated requirement maps to an example or a question, at most twice", async (t) => {
  const { ctx } = workspace(t, { requirements: { list: ["P2025 answers 404", "P2002 answers 409", "P2003 answers 400"], refusals: 0 } });
  const plan = { summary: "Map Prisma errors.", expectedBehaviour: ["given P2025, now 500; after 404"], questions: [], risk: "low" };
  const submit = (args) => executeTool(ctx, "submit_plan", args, PLAN_TOOLS);

  const first = await submit({ ...plan, requirements: [{ requirement: 1, example: 1 }, { requirement: 2, example: 5 }] });
  assert.equal(first.status, "FAILED");
  assert.equal(first.finish, undefined, "a refused plan does not end planning");
  assert.match(first.output, /2\. P2002 answers 409\n3\. P2003 answers 400/, "an example that does not exist covers nothing");
  assert.doesNotMatch(first.output, /P2025/);
  assert.deepEqual(first.plan.questions, ['The ticket says "P2002 answers 409"; this plan does not cover it yet.', 'The ticket says "P2003 answers 400"; this plan does not cover it yet.'], "the refused plan is kept, its gaps shown");

  const mapped = await submit({
    ...plan,
    expectedBehaviour: [...plan.expectedBehaviour, "given P2002, now 500; after 409"],
    questions: ["P2003 is a foreign-key error: should it really be 400?"],
    requirements: [{ requirement: 1, example: 1 }, { requirement: 2, example: 2 }, { requirement: 3, question: 1 }],
  });
  assert.equal(mapped.status, "COMPLETED", "a question covers a requirement the planner doubts");
  assert.equal(mapped.finish.status, "done");
  assert.equal(mapped.plan.requirements, undefined, "the mapping is not part of the stored plan");
  assert.deepEqual(mapped.plan.questions, ["P2003 is a foreign-key error: should it really be 400?"]);

  await submit({ ...plan, filesToEdit: ["src/errors"] });
  const given = await submit({ ...plan, filesToEdit: ["src/errors"] });
  assert.equal(given.status, "COMPLETED", "after two refusals the plan goes to the person");
  assert.equal(given.plan.questions.length, 3, "with every gap as a question");

  const none = workspace(t).ctx;
  assert.equal((await executeTool(none, "submit_plan", plan, PLAN_TOOLS)).status, "COMPLETED", "a ticket with no stated requirement is not gated");
});

// 4bb66909: long project instructions made each step 20,000 to 33,000 tokens, so fixed caps of 80,000 and 40,000 left a plan two reading steps and a review one (row 141).
test("a plan and a review can read for all their steps when long instructions make each step large", async (t) => {
  const { ctx } = workspace(t);
  const prompt = { version: "v1", system: "s", user: "u" };
  const deadline = Date.now() + 60_000;
  const model = (last) => {
    const offered = [];
    const generate = async (request) => {
      offered.push(request.tools.map((tool) => tool.name));
      const [name, args] = offered.length < 14 ? ["search_code", { query: `word${offered.length}` }] : last;
      const toolCalls = [{ id: `c${offered.length}`, name, arguments: args }];
      return { message: { role: "assistant", content: "", toolCalls }, text: "", toolCalls, stopReason: "tool_use", usage: { inputTokens: 33_000, outputTokens: 200 } };
    };
    return { generate, offered };
  };

  const planner = model(["submit_plan", { summary: "Make limits inclusive.", expectedBehaviour: ["given 1 kg, now 2; after 1"], risk: "low" }]);
  const plan = await runPlanner(ctx, prompt, { generate: planner.generate, maxTokens: readingAllowance(5_000_000, PLAN_LEAST_TOKENS), deadline });
  assert.equal(plan.summary, "Make limits inclusive.");
  assert.ok(planner.offered.every((names) => names.includes("read_file")), "never told to submit before it has read");

  const reviewer = model(["verdict", { ...YES_TO_EVERY_CHECK, issues: [], summary: "s" }]);
  const recorder = { create: async () => "id", update: async () => {} };
  const review = await runReviewer(ctx, prompt, { generate: reviewer.generate, recorder, maxTokens: readingAllowance(2_000_000, REVIEW_LEAST_TOKENS), deadline });
  assert.equal(review.approved, true);
  assert.ok(reviewer.offered.every((names) => names.includes("read_file")), "never told to decide before it has read");
});

test("a plan with no file, no question and no requirement covered never reaches the person", async (t) => {
  const { ctx } = workspace(t, { requirements: { list: ["show the limits", "save the limits"], refusals: 0 } });
  const empty = { summary: "placeholder", expectedBehaviour: ["given a card, now no section; after a section"], risk: "low" };
  for (let time = 0; time < 4; time++) {
    const refused = await executeTool(ctx, "submit_plan", empty, PLAN_TOOLS);
    assert.equal(refused.status, "FAILED");
    assert.equal(refused.plan, undefined, "nothing to fall back on");
    assert.match(refused.output, /names no file to change/);
  }
  const generate = async () => {
    const toolCalls = [{ id: "c", name: "submit_plan", arguments: empty }];
    return { message: { role: "assistant", content: "", toolCalls }, text: "", toolCalls, stopReason: "tool_use", usage: { inputTokens: 10, outputTokens: 1 } };
  };
  await assert.rejects(runPlanner(ctx, { version: "v1", system: "s", user: "u" }, { generate, maxTokens: 10_000, deadline: Date.now() + 60_000 }), { name: "PlanNotWrittenError" }, "the plan step tries again");
  assert.equal((await executeTool(ctx, "submit_plan", { ...empty, questions: ["Which limits?"] }, PLAN_TOOLS)).plan.questions[0], "Which limits?", "a question is something to show");
});

// c622e020: "document the setting" had to have an example, and the reviewer then asked for a test of the documentation (row 140).
test("a requirement that asks only for documentation is covered by its file, never by a file a test can check", async (t) => {
  const { ctx } = workspace(t, { requirements: { list: ["the limit is 5", "document the limit"], refusals: 0 } });
  const plan = { summary: "Limit.", expectedBehaviour: ["given 6, now accepted; after refused"], questions: [], risk: "low", filesToEdit: ["GUIDE", "src/new-limit"] };
  const submit = (file, answer) => executeTool(ctx, "submit_plan", { ...plan, testedBy: [{ file, answer }], requirements: [{ requirement: 1, example: 1 }, { requirement: 2, file }] }, PLAN_TOOLS);
  assert.match((await submit("src/new-limit", "no test")).output, /2\. document the limit/, "code still needs its example");
  assert.match((await submit("OTHER", "nothing to test")).output, /2\. document the limit/, "a file the plan does not change covers nothing");
  ctx.requirements.refusals = 0;
  const covered = await submit("GUIDE", "nothing to test");
  assert.equal(covered.status, "COMPLETED");
  assert.deepEqual(covered.plan.questions, []);
});

// Row 83: e7c759ab and 9ffdfc72 sent `"question": 0` beside a real example for every requirement, and lost the whole plan.
test("submit_plan reads an example or question of 0 or null as none, and still refuses a negative one", async (t) => {
  const { ctx } = workspace(t, { requirements: { list: ["count updated rows", "print per property", "keep exit code"], refusals: 0 } });
  const plan = { summary: "Count rows.", expectedBehaviour: ["given 2 rows, now nothing; after 2"], questions: [], risk: "low" };
  const submit = (requirements) => executeTool(ctx, "submit_plan", { ...plan, requirements }, PLAN_TOOLS);

  const stored = await submit([{ requirement: 1, example: 1, question: 0 }, { requirement: 2, example: 1, question: null }, { requirement: 3, example: 1, question: 0 }]);
  assert.equal(stored.status, "COMPLETED", "the call as the model sent it is now a plan");
  assert.equal(stored.finish.status, "done");

  const onlyNone = await submit([{ requirement: 1, example: 1 }, { requirement: 2, example: 1 }, { requirement: 3, question: 0 }]);
  assert.equal(onlyNone.status, "FAILED", "question 0 covers nothing");
  assert.match(onlyNone.output, /3\. keep exit code/);
  assert.match((await submit([{ requirement: 1, example: -1 }])).output, /Invalid arguments for submit_plan: requirements\.0\.example/);
});

test("the planner throws the last refusal when its loop ends without a plan", async (t) => {
  const { ctx } = workspace(t);
  const turn = (toolCalls) => ({ message: { role: "assistant", content: "", toolCalls }, text: "", toolCalls, stopReason: "tool_use", usage: { inputTokens: 10, outputTokens: 1 } });
  const generate = async () => turn([{ id: "c", name: "submit_plan", arguments: { summary: "s", expectedBehaviour: [], risk: "low" } }]);
  const prompt = { version: "planner.v1", system: "s", user: "u" };
  await assert.rejects(runPlanner(ctx, prompt, { generate, maxTokens: 10_000, deadline: Date.now() + 60_000 }), (error) => {
    assert.equal(error.name, "PlanNotWrittenError");
    assert.equal(error.message, "Could not write a plan: Invalid arguments for submit_plan: expectedBehaviour Array must contain at least 1 element(s)");
    return true;
  });
});

test("a verdict that leaves a stated requirement unanswered, or answers no, rejects the change", async (t) => {
  const { ctx } = workspace(t, { requirements: { list: ["P2002 answers 409", "log the Prisma code"], refusals: 0 } });
  const allYes = { ...YES_TO_EVERY_CHECK, issues: [], summary: "s" };
  const review = (requirements) => executeTool(ctx, "verdict", { ...allYes, requirements }, REVIEW_TOOLS);

  const done = await review([{ requirement: 1, answer: "yes", evidence: "errorHandler.ts:56" }, { requirement: 2, answer: "yes", evidence: "errorHandler.ts:60" }]);
  assert.equal(done.verdict.approved, true);
  const skipped = await review([{ requirement: 1, answer: "yes", evidence: "errorHandler.ts:56" }]);
  assert.equal(skipped.verdict.approved, false, "an unanswered requirement fails closed");
  assert.deepEqual(skipped.verdict.issues, ['The ticket\'s requirement 2 ("log the Prisma code") was not checked.']);
  const missed = await review([{ requirement: 1, answer: "yes", evidence: "errorHandler.ts:56" }, { requirement: 2, answer: "no", evidence: "logs only the message" }]);
  assert.deepEqual(missed.verdict.issues, ['The ticket requires "log the Prisma code". No: logs only the message']);
  assert.equal(missed.verdict.checks.requirements, undefined, "requirement answers are not checklist items");
});

/** A run with these cases to account for, `text` in its one added test file, and a finish that takes the answers. */
const withCases = (t, list, text = "test('sum of two', () => add(1, 2));\n", overrides = {}) => {
  const { ctx, root } = workspace(t, { cases: { list }, changedTestFiles: async () => ["tests/added.test.js"], changedFiles: async () => ["tests/added.test.js"], ...overrides });
  fs.writeFileSync(path.join(root, "tests/added.test.js"), text);
  const finish = (cases, status = "done") => run(ctx, "finish", { status, summary: "s", ...(cases === undefined ? {} : { cases }) });
  return { ctx, root, finish };
};

test("finish is refused once for cases not accounted for, with every gap together, then goes on and tells the reviewer", async (t) => {
  const { ctx, finish } = withCases(t, [{ text: "adds two" }, { text: "too many ids" }, { text: "blank id" }, { text: "log text" }]);
  const answers = [
    { case: 1, test: "sum of two", file: "tests/added.test.js" },
    { case: 2, test: "rejects 101 ids", file: "tests/added.test.js" },
    { case: 4, reason: "The log format is not reachable from a test." },
  ];
  const refused = await finish(answers);
  assert.equal(refused.status, "FAILED");
  assert.match(refused.output, /2\. too many ids\n   -> "tests\/added\.test\.js" has no test "rejects 101 ids"\n3\. blank id\n   -> name the test/);
  assert.doesNotMatch(refused.output, /1\. adds two|4\. log text/, "only the gaps");
  assert.equal(ctx.cases.report, undefined);

  const done = await finish(answers);
  assert.equal(done.status, "COMPLETED", "one refusal at most");
  assert.deepEqual(done.finish, { status: "done", summary: "s" });
  assert.match(ctx.cases.report, /its claim, not proof/);
  assert.match(ctx.cases.report, /1\. adds two\n   -> test "sum of two" in tests\/added\.test\.js/);
  assert.match(ctx.cases.report, /3\. blank id\n   -> not accounted for/);
  assert.match(ctx.cases.report, /4\. log text\n   -> no test: The log format/);
});

test("finish needs no second call when every case has a test, one the project already had, or a reason", async (t) => {
  const { ctx, finish } = withCases(t, [{ text: "a" }, { text: "b" }, { text: "c" }]);
  const done = await finish([{ case: "1", test: "sum of two", file: "tests/added.test.js" }, { case: 2, test: "existing test", file: "tests/math.test.js" }, { case: 3, test: null, reason: "docs only ".repeat(100) }]);
  assert.equal(done.status, "COMPLETED");
  assert.equal(ctx.cases.refused, undefined);
});

test("finish asks for no cases when there are none, when it is blocked, or when nothing changed", async (t) => {
  assert.equal((await withCases(t, []).finish()).status, "COMPLETED");
  assert.equal((await withCases(t, [{ text: "a" }]).finish(undefined, "blocked")).status, "COMPLETED");
  assert.equal((await withCases(t, [{ text: "a" }], "", { changedFiles: async () => [] }).finish()).status, "COMPLETED");
});

test("a badly filled list of cases costs one refusal and never the run", async (t) => {
  for (const cases of ["1: sum of two", null, [null, 7, "x", { test: "no number" }, { case: -1 }], [{ case: 1, test: 5 }], [{ case: 1, test: "sum of two", file: "../outside.js" }], [{ case: 1, test: "sum of two", file: "tests" }], [{ case: 1, test: "sum of two" }]]) {
    const { finish } = withCases(t, [{ text: "adds two" }]);
    const first = await finish(cases);
    assert.equal(first.status, "FAILED", JSON.stringify(cases));
    assert.match(first.output, /not accounted for/);
    assert.equal((await finish(cases)).status, "COMPLETED", JSON.stringify(cases));
  }
});

test("a case's test is found by the words of its name, in any language's file", async (t) => {
  for (const [name, text] of [
    ["CanonicalReaderTest.rejectsBlankId", "class CanonicalReaderTest {\n  @Test void rejectsBlankId() {}\n}\n"],
    ["Größe > berechne", "describe('Größe', () => it('berechne', f));\n"],
    ["TestAdd/negative", "func TestAdd(t *testing.T) { t.Run(\"negative\", f) }\n"],
    ["TestNextRun/exactly_at_scheduled_time", "func TestNextRun(t *testing.T) { t.Run(\"exactly at scheduled time\", f) }\n"],
    ["rejectsMissing and rejectsEmpty", "@Test void rejectsMissing() {}\n@Test void rejectsEmpty() {}\n"],
    ["adds and subtracts", "test('adds and subtracts', f);\n"],
  ]) {
    const { finish } = withCases(t, [{ text: "a" }], text);
    assert.equal((await finish([{ case: 1, test: name, file: "tests/added.test.js" }])).status, "COMPLETED", name);
  }
});

test("a case's test that is not in the file is still refused, beside one that is or with its words elsewhere in the file", async (t) => {
  const text = "def test_empty_list():\n    pass\n# a blank value, then a test\n";
  for (const name of ["test_empty_list and test_blank_value", "test_blank_value", "test_empty_list and ", "and"]) {
    const { finish } = withCases(t, [{ text: "a" }], text);
    assert.equal((await finish([{ case: 1, test: name, file: "tests/added.test.js" }])).status, "FAILED", name);
  }
});

// x3 of 2026-12-23, c05a2b2d: the plan's example was wrong, and the agent gave up its right fix over it.
test("what the agent says is wrong with a plan's example reaches the reviewer beside the test it names", async (t) => {
  const { ctx, finish } = withCases(t, [{ text: 'Truncate("Renée", 4) gives "Ren…"' }]);
  assert.equal((await finish([{ case: 1, test: "sum of two", file: "tests/added.test.js", reason: "The ticket counts characters: 4 are René." }])).status, "COMPLETED");
  assert.match(ctx.cases.report, /-> test "sum of two" in tests\/added\.test\.js; the agent adds: The ticket counts characters: 4 are René\./);
});

// The canonical-files run, 77b769b0: refused for MappingPlan.validate, which its test of read() already reached, it wrote a needless copy.
test("code the last review named and no added test names is a note for the reviewer, not a refusal", async (t) => {
  const { ctx, finish } = withCases(t, [{ text: "blank id", mustReach: ["CanonicalReader.read()", "MappingPlan.validate"] }], "@Test void rejectsBlankId() { new CanonicalReader(dir).read(); }\n");
  assert.equal((await finish([{ case: 1, test: "rejectsBlankId", file: "tests/added.test.js" }])).status, "COMPLETED");
  assert.match(ctx.cases.report, /no added test names MappingPlan\.validate: check whether one reaches it/);
});

// Limitation 65's own case: the review asked for CommandLineRunner and the agent tested the easier MappingPlan.
test("a test of an easier class than the review asked for is pointed out to the reviewer", async (t) => {
  const { ctx, finish } = withCases(t, [{ text: "CLI log", mustReach: ["CommandLineRunner"] }], "@Test void hidesIds() { new MappingPlan(); }\n");
  assert.equal((await finish([{ case: 1, test: "hidesIds", file: "tests/added.test.js" }])).status, "COMPLETED");
  assert.match(ctx.cases.report, /no added test names CommandLineRunner/);
});

test("a refused edit of an existing test names the line it drops, and that line only", async (t) => {
  const { ctx, root } = workspace(t);
  const text = "class T {\n  void a() {\n  }\n}\n";
  fs.writeFileSync(path.join(root, "tests/math.test.js"), text);
  ctx.baseContent = async () => text;
  const edit = (oldText, newText) => run(ctx, "edit_file", { path: "tests/math.test.js", oldText, newText });
  // 77b769b0: the new test took the place of the class's last brace, and the agent made a new file instead.
  const brace = await edit("  }\n}\n", "  }\n  void b() {\n  }\n");
  assert.equal(brace.status, "DENIED");
  assert.match(brace.output, /changes or removes line 4, "}": keep that line/);
  assert.match((await edit("  void a() {", "  void renamed() {")).output, /line 2, "  void a\(\) \{"/);
  assert.match((await edit("  void a() {\n  }\n", "  void a() {\n")).output, /line 3, "  }"/);
  assert.equal((await edit("  }\n}\n", "  }\n  void b() {\n  }\n}\n")).status, "COMPLETED");
});

test("a rejecting verdict carries the missing tests it names; an approving one carries none", async (t) => {
  const { ctx } = workspace(t);
  const review = (args) => executeTool(ctx, "verdict", args, REVIEW_TOOLS);
  const allYes = YES_TO_EVERY_CHECK;
  const missingTests = [{ case: "report.json errors", mustReach: ["RunReporter"] }];
  const rejected = await review({ ...allYes, casesCovered: { answer: "no", evidence: "no test reaches RunReporter" }, missingTests, issues: [], summary: "s" });
  assert.deepEqual(rejected.verdict.missingTests, missingTests);
  const approved = await review({ ...allYes, missingTests, issues: [], summary: "s" });
  assert.equal(approved.verdict.missingTests, undefined);
  assert.equal((await review({ ...allYes, issues: [], summary: "s" })).verdict.approved, true, "missingTests is optional");
});

test("answer_finding is offered only with findings, and marks a finding fixed only with a test the round wrote and the command that runs only it", async (t) => {
  const { ANSWER_FINDING_TOOL } = require("../dist/services/sandbox/tools");
  assert.ok(!SANDBOX_TOOLS.some((tool) => tool.name === "answer_finding"), "a run without findings does not see the tool");
  const findings = [{ number: 2, feedbackId: "f2" }, { number: 3, feedbackId: "f3" }];
  const { ctx, root } = workspace(t, { findings, reproduction: { shown: false, newTest: false }, changedTestFiles: async () => ["tests/rows.test.js"] });
  fs.writeFileSync(path.join(root, "tests/rows.test.js"), 'test("reports the header as the header", () => {});\n');
  const answer = (args) => executeTool(ctx, "answer_finding", args, [...SANDBOX_TOOLS, ANSWER_FINDING_TOOL]);

  assert.match((await answer({ feedback: 1, verdict: "not_changed", reason: "x" })).output, /not a finding from a review bot\. Findings in this round: 2, 3/);
  assert.match((await answer({ feedback: 2, verdict: "fixed", reason: "real" })).output, /names the test/);
  assert.match((await answer({ feedback: 2, verdict: "fixed", reason: "real", test: "a test nobody wrote" })).output, /No new or changed test file/);
  assert.match((await answer({ feedback: 2, verdict: "fixed", reason: "real", test: "reports the header as the header" })).output, /gives the command that runs only the test/);
  // A command for the whole file passes on any of its tests' failures, so it must name this test.
  assert.match((await answer({ feedback: 2, verdict: "fixed", reason: "real", test: "reports the header as the header", command: "node --test tests/rows.test.js" })).output, /with the test's name in it/);
  const command = 'node --test --test-name-pattern "reports the header as the header" tests/rows.test.js';
  assert.equal((await answer({ feedback: 2, verdict: "fixed", reason: "real", test: "reports the header as the header", command })).status, "COMPLETED");
  assert.equal((await answer({ feedback: 3, verdict: "not_changed", reason: "src/math.js:2 already rejects it", test: "ignored" })).status, "COMPLETED");
  assert.deepEqual(findings.map((finding) => finding.answer), [
    { verdict: "fixed", reason: "real", test: "reports the header as the header", command },
    { verdict: "not_changed", reason: "src/math.js:2 already rejects it" },
  ]);
});

test("answer_finding refuses \"not_changed\" for a finding whose lines the change edits, and a finding without lines counts its whole file", async (t) => {
  const { ANSWER_FINDING_TOOL } = require("../dist/services/sandbox/tools");
  const findings = [
    { number: 1, feedbackId: "f1", location: { path: "src/reader.java", start: 58, end: 59 } },
    { number: 2, feedbackId: "f2", location: { path: "src/reader.java", start: 10, end: 10 } },
    { number: 3, feedbackId: "f3", location: { path: "src/reader.java" } },
    { number: 4, feedbackId: "f4", location: { path: "src/other.java" } },
  ];
  const { ctx } = workspace(t, { findings, changedLines: async (file) => (file === "src/reader.java" ? [[40, 50], [54, 75]] : []) });
  const answer = (args) => executeTool(ctx, "answer_finding", args, [...SANDBOX_TOOLS, ANSWER_FINDING_TOOL]);
  assert.match((await answer({ feedback: 1, verdict: "not_changed", reason: "not reproducible" })).output, /edits the code this finding names \(src\/reader\.java lines 58-59\)/);
  assert.equal((await answer({ feedback: 2, verdict: "not_changed", reason: "line 10 is untouched" })).status, "COMPLETED");
  assert.match((await answer({ feedback: 3, verdict: "not_changed", reason: "x" })).output, /\(src\/reader\.java\)/);
  assert.equal((await answer({ feedback: 4, verdict: "not_changed", reason: "nothing changed there" })).status, "COMPLETED");
  assert.equal((await answer({ feedback: 1, verdict: "needs_decision", reason: "a person decides" })).status, "COMPLETED");
});

test("a -U0 diff's hunks give the old side's changed lines, an insertion as the two lines around it", () => {
  const { parseChangedLines } = require("../dist/services/workspaceService");
  const diff = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -39,3 +39,8 @@ class\n@@ -49 +54 @@\n@@ -64,0 +70,3 @@\n@@ -0,0 +1 @@\n";
  assert.deepEqual(parseChangedLines(diff), [[39, 41], [49, 49], [64, 65], [0, 1]]);
  assert.deepEqual(parseChangedLines(""), []);
});

/** A refactor's run: no test has to fail first, and today's behaviour is recorded before code changes (limitation 19). */
const recording = (t, over = {}) => {
  const made = workspace(t);
  const changed = new Set();
  const answer = { exitCode: 0 };
  Object.assign(made.ctx, {
    reproduction: { shown: false, newTest: false, notRequiredFor: "refactor" },
    behaviour: {},
    changedFiles: async () => [...changed],
    changedTestFiles: async () => [...changed].filter(made.ctx.isTestFile),
    runCommand: async () => ({ exitCode: answer.exitCode, timedOut: false, output: "" }),
    runCheck: async () => ({ exitCode: answer.exitCode, timedOut: false, output: "" }),
    ...over,
  });
  const edit = async (file, oldText, newText) => {
    const result = await run(made.ctx, "edit_file", { path: file, oldText, newText });
    if (result.status === "COMPLETED") changed.add(file);
    return result;
  };
  return { ...made, changed, answer, edit, command: (command) => run(made.ctx, "run_command", { command }) };
};
const CODE = ["src/math.js", "return a - b;", "return -(b - a);"];

test("code waits until a new test of today's behaviour has passed on it, and then that test only gains lines", async (t) => {
  const { root, ctx, answer, edit, command } = recording(t);
  const refused = await edit(...CODE);
  assert.equal(refused.status, "DENIED");
  assert.match(refused.output, /Record what the code does today before changing it/);

  assert.equal((await edit("tests/keep.test.js", "", "keeps(2)\n")).status, "COMPLETED");
  answer.exitCode = 1;
  assert.match((await command("node tests/keep.test.js")).output, /expect what the code gives/);
  assert.equal((await edit(...CODE)).status, "DENIED", "a failing test records nothing");
  answer.exitCode = 0;
  assert.match((await command("node --version")).output, /does not name the test file you added to/);
  assert.equal((await edit(...CODE)).status, "DENIED");
  assert.match((await command("node tests/keep.test.js")).output, /Recorded: tests\/keep\.test\.js passes/);

  assert.equal((await edit("tests/keep.test.js", "keeps(2)", "keeps(3)")).status, "COMPLETED", "no code changed yet, so the test may be corrected");
  assert.equal((await edit(...CODE)).status, "DENIED", "and has to pass again");
  await command("node tests/keep.test.js");
  assert.deepEqual(ctx.behaviour.recorded, { files: { "tests/keep.test.js": "keeps(3)\n" }, beside: {}, commands: ["node tests/keep.test.js"], checks: [] });

  assert.equal((await edit(...CODE)).status, "COMPLETED");
  const loosened = await edit("tests/keep.test.js", "keeps(3)", "keeps(9)");
  assert.equal(loosened.status, "DENIED");
  assert.match(loosened.output, /Fix the change, not the test/);
  assert.equal((await edit("tests/keep.test.js", "keeps(3)\n", "keeps(3)\nkeeps(4)\n")).status, "COMPLETED");
  fs.writeFileSync(path.join(root, "tests/keep.test.js"), "keeps( 3 )\nkeeps( 4 )\n");
  assert.equal((await edit("tests/keep.test.js", "keeps( 4 )\n", "keeps( 4 )\nkeeps( 5 )\n")).status, "COMPLETED", "a formatter re-spaced it; lines can still be added");
  assert.equal((await edit("tests/keep.test.js", "keeps( 3 )", "keeps( 9 )")).status, "DENIED");
  assert.equal(ctx.behaviour.recorded.files["tests/keep.test.js"], "keeps(3)\n", "what passed on the old code is what is kept");
});

// Row 132: tests go in the project's own test file. "// existing test" is what tests/math.test.js holds at the base.
const EXISTING = "tests/math.test.js";
const inExisting = (t, over) => recording(t, { baseContent: async () => "// existing test\n", ...over });

test("a check records every test file added to; a command records those it names and keeps the others beside them", async (t) => {
  const start = async () => {
    const made = inExisting(t);
    await made.edit("tests/keep.test.js", "", "keeps(2)\n");
    await made.edit(EXISTING, "// existing test\n", "// existing test\n// keep\n");
    return made;
  };
  const checked = await start();
  await run(checked.ctx, "run_check", { check: "test" });
  assert.deepEqual(checked.ctx.behaviour.recorded, { files: { "tests/keep.test.js": "keeps(2)\n", [EXISTING]: "// existing test\n// keep\n" }, beside: {}, commands: [], checks: ["test"] });
  const named = await start();
  await named.command("node tests/keep.test.js");
  assert.deepEqual(named.ctx.behaviour.recorded, { files: { "tests/keep.test.js": "keeps(2)\n" }, beside: { [EXISTING]: "// existing test\n// keep\n" }, commands: ["node tests/keep.test.js"], checks: [] });
});

test("nothing is recorded once a command has changed the code", async (t) => {
  const { ctx, changed, edit, command } = recording(t);
  await edit("tests/keep.test.js", "", "keeps(2)\n");
  changed.add("src/math.js");
  assert.match((await command("node tests/keep.test.js")).output, /files other than tests are already changed \(src\/math\.js\)/);
  assert.equal(ctx.behaviour.recorded, undefined);
});

test("skip_reproduction's reason, or a change kept from the last attempt, opens the code without a recorded test", async (t) => {
  const skipped = recording(t);
  await run(skipped.ctx, "skip_reproduction", { reason: "Only a comment moves." });
  assert.equal((await skipped.edit(...CODE)).status, "COMPLETED");
  assert.equal((await recording(t, { behaviour: { open: true } }).edit(...CODE)).status, "COMPLETED");
});

// Review of 2026-12-23: each of these stopped or misled an agent that did nothing wrong.
test("a file a test command leaves behind is not a change to the code", async (t) => {
  const { ctx, changed, edit, command } = recording(t);
  await edit("tests/keep.test.js", "", "keeps(2)\n");
  changed.add("src/__pycache__/math.pyc");
  assert.match((await command("node tests/keep.test.js")).output, /\[Recorded: /);
  assert.equal((await edit(...CODE)).status, "COMPLETED");
  assert.deepEqual(Object.keys(ctx.behaviour.recorded.files), ["tests/keep.test.js"]);
});

test("correcting one recorded test drops every command recorded so far, and all of them pass again", async (t) => {
  const { ctx, edit, command } = recording(t);
  for (const name of ["one", "two"]) {
    await edit(`tests/${name}.test.js`, "", `${name}(1)\n`);
    await command(`node tests/${name}.test.js`);
  }
  await edit("tests/one.test.js", "one(1)", "one(2)");
  assert.equal(ctx.behaviour.recorded, undefined);
  await command("node tests/two.test.js");
  assert.deepEqual([ctx.behaviour.recorded.commands, Object.keys(ctx.behaviour.recorded.files)], [["node tests/two.test.js"], ["tests/two.test.js"]]);
});

test("a check that was red before the change is not blamed on the new test", async (t) => {
  const { answer, edit, ctx } = recording(t, { failingBefore: { test: "already red" } });
  await edit("tests/keep.test.js", "", "keeps(2)\n");
  answer.exitCode = 1;
  const { output } = await run(ctx, "run_check", { check: "test" });
  assert.match(output, /this check failed before you wrote anything[^\]]*run_command command that names its file/);
  assert.doesNotMatch(output, /its expected value is wrong/);
});

test("finish says at once, and once, that a recorded test file was renamed or removed", async (t) => {
  const { root, ctx, edit, command } = recording(t);
  await edit("tests/keep.test.js", "", "keeps(2)\n");
  await command("node tests/keep.test.js");
  await edit(...CODE);
  fs.renameSync(path.join(root, "tests/keep.test.js"), path.join(root, "tests/renamed.test.js"));
  const finish = () => run(ctx, "finish", { status: "done", summary: "s" });
  assert.match((await finish()).output, /tests\/keep\.test\.js held the tests that passed before your change[\s\S]*rename it back/);
  assert.equal((await finish()).status, "COMPLETED", "verification judges it from here");
});

// python/05, 2026-12-23: refused twice on its import line, the agent put the new imports in the middle of the file.
test("a refused change to a recorded test's import says to add a line beside it, and that edit is accepted", async (t) => {
  const { root, edit, command } = recording(t);
  await edit("tests/keep.test.js", "", "use old\n\nkeeps(2)\n");
  await command("node tests/keep.test.js");
  await edit(...CODE);
  const refused = await edit("tests/keep.test.js", "use old\n", "use old, added\n");
  assert.equal(refused.status, "DENIED");
  assert.match(refused.output, /needs another import, add it as a new line next to the others/);
  assert.equal((await edit("tests/keep.test.js", "use old\n", "use old\nuse added\n")).status, "COMPLETED");
  assert.equal(fs.readFileSync(path.join(root, "tests/keep.test.js"), "utf8"), "use old\nuse added\n\nkeeps(2)\n");
});

test("tests added to an existing test file are recorded, and its old lines and the new ones only gain lines", async (t) => {
  const { ctx, edit, command } = inExisting(t);
  assert.equal((await edit(EXISTING, "// existing test\n", "// existing test\nkeeps(2)\n")).status, "COMPLETED");
  assert.match((await command("node tests/math.test.js")).output, /\[Recorded: tests\/math\.test\.js passes/);
  assert.equal(ctx.behaviour.recorded.files[EXISTING], "// existing test\nkeeps(2)\n");
  assert.equal((await edit(...CODE)).status, "COMPLETED");
  assert.equal((await edit(EXISTING, "keeps(2)", "keeps(3)")).status, "DENIED");
  assert.equal((await edit(EXISTING, "// existing test\n", "// existing test\nuse added\n")).status, "COMPLETED");
});

test("an existing test file with nothing added but blank lines records nothing", async (t) => {
  const { ctx, edit, command } = inExisting(t);
  await edit(EXISTING, "// existing test\n", "// existing test\n\n  \n");
  assert.doesNotMatch((await command("node tests/math.test.js")).output, /Recorded: /);
  assert.equal(ctx.behaviour.recorded, undefined);
  assert.equal((await edit(...CODE)).status, "DENIED");
});

test("a test file whose lines the plan changes is not recorded, as its copy would fail the right change; another file is", async (t) => {
  const { ctx, edit, command } = inExisting(t, { approvedTestLines: [{ file: EXISTING, line: 1, text: "// existing test", expect: "x" }] });
  await edit(EXISTING, "// existing test\n", "// existing test\nkeeps(2)\n");
  assert.match((await command("node tests/math.test.js")).output, /the approved plan changes lines of tests\/math\.test\.js.*in another test file/);
  assert.equal((await edit(...CODE)).status, "DENIED");
  await edit("tests/keep.test.js", "", "keeps(2)\n");
  assert.match((await run(ctx, "run_check", { check: "test" })).output, /\[Recorded: tests\/keep\.test\.js passes/);
  assert.deepEqual(Object.keys(ctx.behaviour.recorded.files), ["tests/keep.test.js"]);
  assert.equal((await edit(EXISTING, "// existing test\n", "// changed as approved\n")).status, "COMPLETED");
});

test("a failing run on the unchanged code says to use a new file when the tests already there fail too", async (t) => {
  const { answer, edit, command } = inExisting(t);
  await edit(EXISTING, "// existing test\n", "// existing test\nkeeps(2)\n");
  answer.exitCode = 1;
  assert.match((await command("node tests/math.test.js")).output, /tests that were in that file before fail too, or cannot run here, put yours in a new test file/);
});

test("the reviewer is told when only an existing test file's old lines name what the last review asked for", async (t) => {
  const { ctx, root } = workspace(t, {
    cases: { list: [{ text: "negative", mustReach: ["add"] }] },
    changedTestFiles: async () => [EXISTING],
    baseContent: async () => "add(1, 2)\n",
  });
  const cases = [{ case: 1, test: "other", file: EXISTING }];
  fs.writeFileSync(path.join(root, EXISTING), "add(1, 2)\nother(1)\n");
  assert.equal((await run(ctx, "finish", { status: "done", summary: "s", cases })).status, "COMPLETED");
  assert.match(ctx.cases.report, /no added test names add/);
  fs.writeFileSync(path.join(root, EXISTING), "add(1, 2)\nother(1)\nadd(-1, 2)\n");
  await run(ctx, "finish", { status: "done", summary: "s", cases });
  assert.doesNotMatch(ctx.cases.report, /no added test names/);
});

test("a changed test line is judged without the tests added around it, which could hide that it was weakened", (t) => {
  const { withoutAddedHunks } = require("../dist/services/workspaceService");
  const { execFileSync } = require("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hunks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const judged = (base, next) => {
    fs.writeFileSync(path.join(dir, "a"), base);
    fs.writeFileSync(path.join(dir, "b"), next);
    let diff = "";
    try {
      execFileSync("git", ["-c", "core.autocrlf=false", "diff", "--no-index", "-U0", "a", "b"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      diff = error.stdout.toString();
    }
    return withoutAddedHunks(base, diff);
  };
  assert.equal(judged("use\none(1)\ntwo(2)\n", "use\nuse more\none(1)\nweak()\nadded(3)\n"), "use\none(1)\nweak()\n");
  assert.equal(judged("a\nb\nc\n", "a\nc\nd\n"), "a\nc\n", "a removed line stays removed");
  assert.equal(judged("a\r\nb\r\n", "a\r\nB\r\nc\r\n"), "a\r\nB\r\n");
  assert.equal(judged("a\nb", "a\nB\nc"), "a\nB");
});

// go/06, 2026-12-23: both runs were refused lining up a table of their own new test, and shipped it unformatted.
test("a test added after recording may be tidied or corrected; the recorded lines beside it may not", async (t) => {
  const { edit, command } = inExisting(t);
  await edit(EXISTING, "// existing test\n", "// existing test\nkeeps(2)\n");
  await command("node tests/math.test.js");
  await edit(...CODE);
  await edit(EXISTING, "keeps(2)\n", "keeps(2)\nadded( 3)\n");
  assert.equal((await edit(EXISTING, "added( 3)", "added(3)")).status, "COMPLETED");
  assert.equal((await edit(EXISTING, "keeps(2)", "keeps( 2)")).status, "DENIED");
  assert.equal((await edit(EXISTING, "added(3)\n", "")).status, "COMPLETED");
  assert.equal((await edit(EXISTING, "// existing test\n", "")).status, "DENIED", "the project's own line");
});

test("the reviewer is not told the rule was broken on a retry that keeps an earlier attempt's change", () => {
  const { describeBehaviour } = require("../dist/services/sandbox/tools");
  assert.equal(describeBehaviour({ behaviour: { open: true }, reproduction: {} }, true), "");
  assert.match(describeBehaviour({ behaviour: {}, reproduction: {} }, true), /Code changed before any test/);
});

test("submit_plan needs an answer about tests for each existing file it changes, and only real test files count", async (t) => {
  const { ctx } = workspace(t, { requirements: { list: [], refusals: 0 } });
  const submit = (testedBy) => executeTool(ctx, "submit_plan", { summary: "s", expectedBehaviour: ["a"], risk: "low", filesToEdit: ["src/math.js", "src/new.js", "tests/new.test.js"], testedBy }, PLAN_TOOLS);
  const silent = await submit([]);
  assert.equal(silent.status, "FAILED");
  assert.match(silent.output, /testedBy does not say, for src\/math\.js, whether/);
  const invented = await submit([{ file: "src/math.js", answer: "tests", tests: ["tests/none.test.js", "src/dup.js"] }]);
  assert.equal(invented.status, "FAILED", "a file that does not exist, or is no test, is no answer");
  const given = await submit([{ file: "src/math.js", answer: "tests", tests: ["tests/math.test.js", "tests/none.test.js"] }]);
  assert.equal(given.status, "COMPLETED");
  assert.deepEqual(given.plan.testedBy, [{ file: "src/math.js", answer: "tests", tests: ["tests/math.test.js"] }]);
  const unsaid = await submit([]);
  assert.equal(unsaid.status, "COMPLETED", "after two refusals the plan goes to the person");
  assert.deepEqual(unsaid.plan.testedBy, [{ file: "src/math.js", answer: "not said", tests: [] }]);
});

// Limitation 135.
test("compare_versions runs one command on both versions and never lets a source file the project had onto the old one", async (t) => {
  const { COMPARE_VERSIONS_TOOL } = require("../dist/services/sandbox/tools");
  const { root, ctx } = workspace(t);
  const passed = (output) => ({ exitCode: 0, timedOut: false, output });
  const failed = (output) => ({ exitCode: 1, timedOut: false, output });
  const runs = [];
  let result = { old: passed("[2, 10]\n"), now: passed("[10, 2]\n") };
  ctx.oldVersion = { made: [], run: async (...args) => (runs.push(args), result) };
  const compare = (args) => executeTool(ctx, "compare_versions", args, [...SANDBOX_TOOLS, COMPARE_VERSIONS_TOOL]);

  assert.match((await run(ctx, "compare_versions", { command: "x" })).output, /Unknown tool/, "a run without an old version does not have it");
  assert.equal((await compare({ command: "x", files: ["src/math.js"] })).status, "DENIED");
  assert.equal((await compare({ command: "x", files: ["../other"] })).status, "DENIED");
  assert.equal((await compare({ command: "x", files: ["src/none.js"] })).status, "FAILED");
  assert.equal((await compare({})).status, "FAILED");
  assert.equal((await compare({ command: "", files: [], notNeeded: " ", timeoutSeconds: 5 })).status, "FAILED");
  assert.equal((await compare({ command: "x", timeoutSeconds: 100000 })).status, "FAILED");
  assert.deepEqual(runs, []);

  fs.writeFileSync(path.join(root, "probe.js"), "1\n");
  const different = await compare({ command: "sort", files: ["probe.js", "tests/math.test.js"], timeoutSeconds: 5 });
  assert.match(different.output, /Old version: PASSED\n\[2, 10\][\s\S]*Your change: PASSED\n\[10, 2\][\s\S]*not the same/);
  assert.deepEqual(runs, [["sort", ["probe.js", "tests/math.test.js"], 5000]]);
  // As a model that fills in every field calls it.
  for (const notNeeded of ["", " ", "not applicable"]) assert.equal((await compare({ command: "sort", files: [], timeoutSeconds: 300, notNeeded })).status, "COMPLETED");
  assert.equal(ctx.oldVersion.notNeeded, undefined);
  assert.equal(runs.length, 4);
  result = { old: passed("a"), now: passed("a") };
  assert.match((await compare({ command: "same" })).output, /exactly the same output/);
  result = { old: failed("not found"), now: failed("not found") };
  assert.match((await compare({ command: "typo" })).output, /failed on both, so this does not count/);
  assert.deepEqual(ctx.oldVersion.made.map(({ command }) => command), ["sort", "same"]);
  result = { old: failed("refused"), now: passed("a") };
  for (const command of ["one", "same", "two"]) await compare({ command });
  assert.deepEqual(ctx.oldVersion.made.map(({ command }) => command), ["one", "same", "two"], "the last three, each once");
});

test("finish reminds once, together with the missing cases, that nothing was compared with the old version", async (t) => {
  const { COMPARE_VERSIONS_TOOL } = require("../dist/services/sandbox/tools");
  const { ctx } = workspace(t);
  const oldVersion = () => ({ made: [], run: async () => ({}) });
  const done = { status: "done", summary: "same" };
  ctx.oldVersion = oldVersion();
  ctx.cases = { list: [{ text: "adds" }] };
  const first = await run(ctx, "finish", done);
  assert.match(first.output, /these cases are not accounted for[\s\S]*nothing was compared with the old version/);
  assert.equal((await run(ctx, "finish", done)).finish.status, "done", "never twice");

  ctx.oldVersion = oldVersion();
  assert.equal((await run(ctx, "finish", { status: "blocked", summary: "no" })).finish.status, "blocked");
  await executeTool(ctx, "compare_versions", { command: "", files: [], timeoutSeconds: 300, notNeeded: "Only a build tool changed." }, [...SANDBOX_TOOLS, COMPARE_VERSIONS_TOOL]);
  assert.equal(ctx.oldVersion.notNeeded, "Only a build tool changed.");
  assert.equal((await run(ctx, "finish", done)).finish.status, "done", "a reason is enough");
});

test("an optional field a model leaves empty counts as not given, and an empty required one keeps its meaning", async (t) => {
  const { ANSWER_FINDING_TOOL } = require("../dist/services/sandbox/tools");
  const { root, ctx } = workspace(t);
  assert.equal((await run(ctx, "list_files", { path: "" })).status, "COMPLETED");
  ctx.findings = [{ number: 1, feedbackId: "f" }];
  const answer = await executeTool(ctx, "answer_finding", { feedback: 1, verdict: "needs_decision", reason: "Two ways.", test: "", command: "" }, [...SANDBOX_TOOLS, ANSWER_FINDING_TOOL]);
  assert.equal(answer.status, "COMPLETED", answer.output);
  assert.equal((await run(ctx, "edit_file", { path: "src/new.js", oldText: "", newText: "x\n" })).status, "COMPLETED");
  assert.equal(fs.readFileSync(path.join(root, "src/new.js"), "utf8"), "x\n");
  assert.equal((await run(ctx, "run_command", { command: "" })).status, "FAILED");
});
