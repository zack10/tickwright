// What real agents did to recorded tests (limitation 19), replayed in real containers with no model: a formatter,
// a rename, code moved to another file, caches a test command leaves. Skips without Docker.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const workspace = require("../dist/services/workspaceService");
const { executeTool } = require("../dist/services/sandbox/tools");
const { proveRecordedTests, recordedChecks } = require("../dist/services/agentGraph/recordedTests");

let skip = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore" });
} catch {
  skip = "Docker is not available";
}

const GO = { language: "Go", image: "golang:1.23-alpine", env: { CGO_ENABLED: "0", GOTOOLCHAIN: "local" }, checks: { test: ["go", "test", "./..."] } };
const PYTHON = { language: "Python", image: "python:3.12-slim", env: {}, checks: { test: ["python", "-m", "unittest", "discover", "-s", "tests", "-t", "."] } };
const SHELL = { language: "Shell", image: "python:3.12-slim", env: {}, checks: { test: ["sh", "-c", "cat src/*.sh tests/*.sh | sh -e"] } };
const GO_FILES = {
  "go.mod": "module example.com/cut\n\ngo 1.23\n",
  "cut/cut.go": "package cut\n\nfunc Cut(s string, n int) string {\n\tif len(s) <= n {\n\t\treturn s\n\t}\n\treturn s[:n]\n}\n",
};
// The struct's fields are not lined up, as an agent writes them; gofmt lines them up.
const GO_TEST = 'package cut\n\nimport "testing"\n\nfunc TestKeep(t *testing.T) {\n\tc := struct {\n\t\tin string\n\t\tlongest int\n\t}{"abcd", 3}\n\tif got := Cut(c.in, c.longest); got != "abc" {\n\t\tt.Error(got)\n\t}\n}\n';
const PYTHON_FILES = {
  "shop/__init__.py": "",
  "shop/tax.py": "def tax(n):\n    return n // 5\n",
  "shop/bill.py": "from shop import tax as rates\n\ndef bill(n):\n    return n + rates.tax(n)\n",
  "tests/__init__.py": "",
};
const pythonTest = (from, name, given, expected) => `import unittest\nfrom ${from} import ${name}\n\nclass Keep(unittest.TestCase):\n    def test_keep(self):\n        self.assertEqual(${name}(${given}), ${expected})\n`;

/** An agent's attempt on a repository, with the real tools, sandbox and proof; only the model is missing. */
const attempt = async (t, base, files) => {
  const id = crypto.randomUUID();
  const root = workspace.workspacePath(id);
  const toolchain = { protectedPaths: [], services: [], ...base };
  t.after(async () => {
    await workspace.stopSandbox(id).catch(() => {});
    await workspace.removeWorkspace(id).catch(() => {});
  });
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  await workspace.startSandbox(id, toolchain);
  const isTestFile = (file) => /(^|\/)(tests\/|test_)|_test\.go$/.test(file);
  const ctx = {
    root,
    protectedPaths: [],
    checkScripts: ["test"],
    isTestFile,
    isBaseFile: (file) => files[file] !== undefined,
    baseContent: async (file) => files[file],
    reproduction: { shown: false, newTest: false, notRequiredFor: "refactor" },
    behaviour: {},
    reclaimPaths: (paths) => workspace.reclaimPaths(id, paths),
    asItIsNow: (work) => workspace.withPartialChange(id, () => true, work),
    changedFiles: () => workspace.changedFiles(id),
    changedTestFiles: async () => (await workspace.changedFiles(id)).filter(isTestFile),
    runCheck: () => workspace.keepOutputOutOfDiffs(id, () => workspace.execInSandbox(id, toolchain.checks.test, 120_000, [])),
    runCommand: (command) => workspace.execInSandbox(id, ["sh", "-c", command], 120_000, []),
  };
  const tool = async (name, args) => executeTool(ctx, name, args);
  return {
    id,
    ctx,
    tool,
    command: async (command) => (await tool("run_command", { command })).output,
    check: async () => (await tool("run_check", { check: "test" })).output,
    edit: async (file, oldText, newText) => (await tool("edit_file", { path: file, oldText, newText })).status,
    prove: async () => {
      const recorded = ctx.behaviour.recorded ?? null;
      const checks = [{ name: "test", command: toolchain.checks.test }];
      await workspace.prepareVerification(id, toolchain.image, []);
      const { results } = await workspace.verifyWorkspace(id, toolchain, { run: [...checks, ...recordedChecks(recorded).map((check) => ({ ...check, optional: true }))], unavailable: [] });
      const diff = await workspace.gitDiff(id);
      const proof = await proveRecordedTests(id, toolchain, recorded, results, checks, [], null, {}, async () => {});
      assert.equal(await workspace.gitDiff(id), diff, "the change is as it was after the proof");
      return proof;
    },
  };
};

test("a recorded test the project's own formatter re-spaced still proves the change", { skip, timeout: 300_000 }, async (t) => {
  const run = await attempt(t, GO, GO_FILES);
  assert.equal(await run.edit("cut/keep_test.go", "", GO_TEST), "COMPLETED");
  assert.match(await run.check(), /\[Recorded: cut\/keep_test\.go/);
  assert.equal(await run.edit("cut/cut.go", "\tif len(s) <= n {\n\t\treturn s\n\t}\n\treturn s[:n]\n", "\treturn s[:min(n, len(s))]\n"), "COMPLETED");
  assert.match(await run.command("gofmt -w cut/cut.go cut/keep_test.go && go test ./..."), /PASSED/);
  const { proof, broken } = await run.prove();
  assert.deepEqual([proof.proven, proof.altered, broken], [true, ["cut/keep_test.go"], undefined]);
});

test("a rename is recovered in the same attempt: the refusal says how, and a test through the caller proves it", { skip, timeout: 300_000 }, async (t) => {
  const run = await attempt(t, PYTHON, PYTHON_FILES);
  const rename = async () => {
    assert.equal(await run.edit("shop/tax.py", "def tax(", "def sales_tax("), "COMPLETED");
    assert.equal(await run.edit("shop/bill.py", "rates.tax(", "rates.sales_tax("), "COMPLETED");
  };
  await run.edit("tests/test_keep.py", "", pythonTest("shop.tax", "tax", 11, 2));
  assert.match(await run.check(), /\[Recorded: /);
  await rename();
  assert.match(await run.check(), /cannot import name 'tax'/);
  const byCaller = ["tests/test_keep.py", pythonTest("shop.tax", "tax", 11, 2), pythonTest("shop.bill", "bill", 11, 13)];
  const refused = await run.tool("edit_file", { path: byCaller[0], oldText: byCaller[1], newText: byCaller[2] });
  assert.equal(refused.status, "DENIED");
  assert.match(refused.output, /the test uses a name your change removes, put the code back, correct the test and see it pass again first/);
  await run.edit("shop/tax.py", "def sales_tax(", "def tax(");
  await run.edit("shop/bill.py", "rates.sales_tax(", "rates.tax(");
  assert.equal(await run.edit(...byCaller), "COMPLETED");
  assert.match(await run.check(), /\[Recorded: /);
  await rename();
  assert.equal((await run.prove()).proof.proven, true);
});

test("code moved to another file breaks a command that lists files, with advice that fits, and the project's check proves the move", { skip, timeout: 300_000 }, async (t) => {
  const files = { "src/cut.sh": "cut3() { printf '%.3s' \"$1\"; }\n" };
  const attemptWith = async (record) => {
    const run = await attempt(t, SHELL, files);
    await run.edit("tests/keep.sh", "", 'test "$(cut3 abcd)" = abc\n');
    assert.match(await record(run), /\[Recorded: /);
    assert.equal(await run.edit("src/a_shorten.sh", "", "shorten() { printf '%.3s' \"$1\"; }\n"), "COMPLETED");
    assert.equal(await run.edit("src/cut.sh", "printf '%.3s' \"$1\"", 'shorten "$1"'), "COMPLETED");
    return run.prove();
  };
  const { broken } = await attemptWith((run) => run.command("cat src/cut.sh tests/keep.sh | sh -e"));
  assert.match(broken, /shorten: not found/);
  assert.match(broken, /run the test with run_check, or with a command that covers the whole package/);
  assert.equal((await attemptWith((run) => run.check())).proof.proven, true);
});

test("caches a test command leaves in the repository do not stop the agent or the proof", { skip, timeout: 300_000 }, async (t) => {
  const run = await attempt(t, PYTHON, PYTHON_FILES);
  await run.edit("tests/test_keep.py", "", pythonTest("shop.tax", "tax", 11, 2));
  assert.match(await run.command("python -m unittest tests.test_keep"), /\[Recorded: tests\/test_keep\.py/);
  assert.ok((await run.ctx.changedFiles()).some((file) => file.includes("__pycache__")), "the cache really is in the way");
  assert.equal(await run.edit("shop/tax.py", "return n // 5", "return int(n / 5)"), "COMPLETED");
  assert.equal((await run.prove()).proof.proven, true);
});

test("a change that alters a result is still caught, with a test the agent then loosened", { skip, timeout: 300_000 }, async (t) => {
  const run = await attempt(t, PYTHON, PYTHON_FILES);
  await run.edit("tests/test_keep.py", "", pythonTest("shop.tax", "tax", 11, 2));
  await run.check();
  assert.equal(await run.edit("shop/tax.py", "return n // 5", "return n // 4 + 1"), "COMPLETED");
  assert.match(await run.command("sed -i 's/assertEqual(tax(11), 2)/assertTrue(tax(11))/' tests/test_keep.py && python -m unittest tests.test_keep"), /PASSED/);
  const { proof, broken } = await run.prove();
  assert.equal(proof.proven, false);
  assert.match(broken, /3 != 2/);
});

test("tests added to the project's own test file prove a refactor, with a test and import of new code and a formatter after it", { skip, timeout: 300_000 }, async (t) => {
  const existing = 'package cut\n\nimport "testing"\n\nfunc TestShort(t *testing.T) {\n\tif Cut("a", 3) != "a" {\n\t\tt.Error("short")\n\t}\n}\n';
  const run = await attempt(t, GO, { ...GO_FILES, "cut/cut_test.go": existing });
  const file = "cut/cut_test.go";
  const keep = 'func TestKeep(t *testing.T) {\n\tif Cut("abcd", 3) != "abc" {\n\t\tt.Error("keep")\n\t}\n}\n\n';
  assert.equal(await run.edit(file, "func TestShort", `${keep}func TestShort`), "COMPLETED");
  assert.match(await run.check(), /\[Recorded: cut\/cut_test\.go/);
  assert.equal(await run.edit("cut/cut.go", "\tif len(s) <= n {\n\t\treturn s\n\t}\n\treturn s[:n]\n}\n", "\treturn s[:limit(n, len(s))]\n}\n\nfunc limit(a, b int) int { return min(a, b) }\n"), "COMPLETED");
  // The old code has no limit(): this file does not build there, so the copy recorded before it is what runs.
  assert.equal(await run.edit(file, 'import "testing"\n', 'import "strings"\nimport "testing"\n'), "COMPLETED");
  assert.equal(await run.edit(file, "func TestShort", 'func TestLimit(t *testing.T) {\n\tif limit(3, len(strings.Repeat("a", 9))) != 3 {\n\t\tt.Error("limit")\n\t}\n}\n\nfunc TestShort'), "COMPLETED");
  assert.match(await run.command("gofmt -w cut/*.go && go test ./..."), /PASSED/);
  const { proof, broken } = await run.prove();
  assert.deepEqual([proof.proven, broken], [true, undefined]);
});

test("a result altered by the change is caught by a test added to the project's own test file", { skip, timeout: 300_000 }, async (t) => {
  const file = "tests/test_tax.py";
  const run = await attempt(t, PYTHON, { ...PYTHON_FILES, [file]: "import unittest\nfrom shop.tax import tax\n\nclass Tax(unittest.TestCase):\n    def test_zero(self):\n        self.assertEqual(tax(0), 0)\n" });
  assert.equal(await run.edit(file, "    def test_zero(self):\n", "    def test_keep(self):\n        self.assertEqual(tax(11), 2)\n\n    def test_zero(self):\n"), "COMPLETED");
  assert.match(await run.check(), /\[Recorded: /);
  assert.equal(await run.edit("shop/tax.py", "return n // 5", "return n // 4 + n % 2"), "COMPLETED");
  assert.match(await run.command(`sed -i 's/tax(11), 2/tax(11), tax(11)/' ${file} && python -m unittest tests.test_tax`), /PASSED/);
  const { proof, broken } = await run.prove();
  assert.equal(proof.proven, false);
  assert.match(broken, /3 != 2/);
});

// d3ed414e, 2026-12-26: a change that passed every check was deleted because `sed <notes in /tmp>; tail <test file>` had
// been recorded as a test; the notes are not in verification's container.
test("reading the new test file is not recorded as a test, and does not cancel the run that is one", { skip, timeout: 300_000 }, async (t) => {
  const run = await attempt(t, PYTHON, PYTHON_FILES);
  await run.edit("tests/test_keep.py", "", pythonTest("shop.tax", "tax", 11, 2));
  assert.match(await run.check(), /\[Recorded: /);
  await run.command("echo notes > /tmp/notes");
  await run.command("cat /tmp/notes; tail -3 tests/test_keep.py; cat /tmp/notes");
  assert.deepEqual([run.ctx.behaviour.recorded.commands, run.ctx.behaviour.recorded.checks], [[], ["test"]]);
  assert.equal(await run.edit("shop/tax.py", "return n // 5", "return int(n / 5)"), "COMPLETED");
  assert.deepEqual([(await run.prove()).proof.proven], [true]);
});

test("a command that cannot fail when the test does is not recorded, in any language, and the agent is told why", { skip, timeout: 600_000 }, async (t) => {
  for (const [base, files, file, text, fakes, real] of [
    [PYTHON, PYTHON_FILES, "tests/test_keep.py", pythonTest("shop.tax", "tax", 11, 2), ["cat tests/test_keep.py", "python -m unittest tests.test_keep > /tmp/log 2>&1; tail -5 /tmp/log"], "python -m unittest tests.test_keep"],
    [GO, GO_FILES, "cut/keep_test.go", GO_TEST, ["wc -l cut/keep_test.go", "go test ./cut -run keep_test || true"], "go test ./cut/cut.go ./cut/keep_test.go"],
  ]) {
    const run = await attempt(t, base, files);
    await run.edit(file, "", text);
    for (const fake of fakes) {
      assert.match(await run.command(fake), /\[Not recorded as today's behaviour: this still passes when/, fake);
      assert.equal(run.ctx.behaviour.recorded, undefined, fake);
      assert.equal(fs.readFileSync(path.join(run.ctx.root, file), "utf8"), text, "the test is back as it was");
    }
    assert.match(await run.command(real), /\[Recorded: /, real);
    assert.equal(fs.readFileSync(path.join(run.ctx.root, file), "utf8"), text);
  }
});

test("a check that does not run the new test is not recorded", { skip, timeout: 300_000 }, async (t) => {
  const run = await attempt(t, { ...PYTHON, checks: { test: ["python", "-c", "import shop.tax"] } }, PYTHON_FILES);
  await run.edit("tests/test_keep.py", "", pythonTest("shop.tax", "tax", 11, 2));
  assert.match(await run.check(), /\[Not recorded as today's behaviour: this still passes when/);
  assert.match(await run.command("python -m unittest tests.test_keep"), /\[Recorded: /);
});

test("a command that writes its own test file is recorded, as spoiling the file cannot judge it", { skip, timeout: 300_000 }, async (t) => {
  const run = await attempt(t, PYTHON, PYTHON_FILES);
  const text = pythonTest("shop.tax", "tax", 11, 2);
  assert.match(await run.command(`cat > tests/test_keep.py <<'EOF'\n${text}EOF\npython -m unittest tests.test_keep`), /\[Recorded: /);
  assert.equal(fs.readFileSync(path.join(run.ctx.root, "tests/test_keep.py"), "utf8"), text);
});

test("a change set aside when the server stopped is put back before the run continues", { skip, timeout: 300_000 }, async (t) => {
  const run = await attempt(t, PYTHON, PYTHON_FILES);
  await run.edit("tests/test_keep.py", "", pythonTest("shop.tax", "tax", 11, 2));
  await run.check();
  await run.edit("shop/tax.py", "return n // 5", "return int(n / 5)");
  const whole = await workspace.gitDiff(run.id);
  // The process dies while only the tests are in place and one of them is spoiled: nothing after this point runs.
  let stopped;
  const paused = new Promise((resolve) => (stopped = resolve));
  void workspace.withPartialChange(run.id, (file) => file.startsWith("tests/"), async () => {
    await workspace.reclaimPaths(run.id, ["tests/test_keep.py"]);
    fs.writeFileSync(path.join(run.ctx.root, "tests/test_keep.py"), "spoiled");
    stopped();
    return new Promise(() => {});
  });
  await paused;
  assert.notEqual(await workspace.gitDiff(run.id), whole);
  await workspace.restoreSetAside(run.id);
  assert.equal(await workspace.gitDiff(run.id), whole);
  await workspace.restoreSetAside(run.id);
  assert.equal(await workspace.gitDiff(run.id), whole, "nothing set aside, nothing to do");
});

test("a saved change comes back exactly after a later attempt changed the same files, and is refused when it cannot", { skip, timeout: 180_000 }, async (t) => {
  const id = crypto.randomUUID();
  const root = workspace.workspacePath(id);
  t.after(() => workspace.removeWorkspace(id).catch(() => {}));
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "ignore" });
  write("src/a.sh", "echo a\n");
  write("src/gone.sh", "echo gone\n");
  write("src/dos.sh", "echo dos\r\n");
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("add", ".");
  git("commit", "-q", "-m", "base");

  // Every kind of change: edited, deleted, new, new and binary, Windows line ends.
  write("src/a.sh", "echo first\n");
  write("src/dos.sh", "echo dos\r\necho first\r\n");
  write("src/new.sh", "echo new\n");
  write("src/icon.bin", Buffer.from([0, 255, 1, 13, 10, 0]));
  fs.rmSync(path.join(root, "src/gone.sh"));
  const saved = await workspace.saveChange(id);
  assert.match(saved.diff, /GIT binary patch/);

  // A later attempt edits them again, and one of its checks hides a file of the saved change from diffs.
  write("src/a.sh", "echo second\n");
  write("src/gone.sh", "echo back\n");
  write("src/new.sh", "echo second\n");
  write("src/later.sh", "echo later\n");
  fs.appendFileSync(path.join(root, ".git/info/exclude"), "/src/new.sh\n");
  await workspace.putChangeBack(id, saved);
  assert.equal(await workspace.gitDiff(id), saved.diff);
  assert.equal(fs.existsSync(path.join(root, "src/later.sh")), false);
  assert.deepEqual([...fs.readFileSync(path.join(root, "src/icon.bin"))], [0, 255, 1, 13, 10, 0]);

  await assert.rejects(workspace.putChangeBack(id, { ...saved, excluded: "/src/new.sh\n" }), workspace.ChangeNotRestoredError);
});
