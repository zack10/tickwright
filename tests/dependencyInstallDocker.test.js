// Approved dependency lines written and installed in real containers, with no model (limitation 52). The package manager
// is a few shell lines, so nothing here is one tool's behaviour. Skips without Docker.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const workspace = require("../dist/services/workspaceService");
const { installDependencies, describeDependenciesForApprover, describeForAgent, describeForReviewer } = require("../dist/services/agentGraph/dependencies");
const { describeComparisonsForReviewer, oldVersionFor, repeatComparisons } = require("../dist/services/agentGraph/comparison");

let skip = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore" });
} catch {
  skip = "Docker is not available";
}

// deps.txt lists "name version"; installing copies it to installed/ and writes the lockfile.
const INSTALL = "grep -q missing deps.txt && { echo 'no such package: missing' >&2; exit 1; }; mkdir -p installed && cp deps.txt installed/list && sed 's/$/ sha/' deps.txt > deps.lock";
const FILES = {
  "deps.txt": "tool 1\nother 1\n",
  "deps.lock": "tool 1 sha\nother 1 sha\n",
  "notes.txt": "notes\n",
  "app.sh": "grep -q 'tool 1' installed/list\n",
};
const TOOLCHAIN = {
  image: "python:3.12-slim",
  env: {},
  setup: ["sh", "-c", "mkdir -p installed && cp deps.txt installed/list"],
  updateDependencies: ["sh", "-c", INSTALL],
  checks: { test: ["sh", "app.sh"], list: ["test", "-f", "installed/list"] },
  testFilePatterns: [],
  protectedPaths: [],
  dependencyFiles: ["deps.txt", "deps.lock", "new.lock"],
};
const line = (number, text, after, file = "deps.txt") => ({ file, line: number, text, after, why: "" });

const install = async (t, { lines, toolchain = {}, secrets = {}, setUpFirst = true }) => {
  const id = crypto.randomUUID();
  const root = workspace.workspacePath(id);
  t.after(() => workspace.removeWorkspace(id).catch(() => {}));
  for (const [file, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "core.fileMode", "false");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  const chain = { ...TOOLCHAIN, ...toolchain };
  const checks = Object.entries(chain.checks).map(([name, command]) => ({ name, command }));
  const options = { secrets };
  const before = setUpFirst ? await workspace.setupWorkspace(id, chain, checks, options) : { baseline: [], setupOutputs: [] };
  const result = await installDependencies(id, { baseSha, lines, toolchain: chain, policy: null, checks, options, before });
  return { id, root, baseSha, git, chain, before, result };
};

test("approved lines are installed and become the code the agent starts from, while the published diff keeps them", { skip }, async (t) => {
  const { id, root, baseSha, git, result, before } = await install(t, { lines: [line(1, "tool 1", "tool 2\nextra 1")] });
  assert.ok(before.baseline.every((check) => check.passed));
  const { installed, setup } = result;
  assert.deepEqual(installed.broken, ["test"], "what the new version broke is the agent's to fix");
  assert.deepEqual(installed.files, [{ file: "deps.lock", added: 2, removed: 1 }, { file: "deps.txt", added: 2, removed: 1 }]);
  assert.deepEqual([installed.rewritten, installed.leftOut], [[], []]);
  assert.match(describeForAgent(installed), /compare_versions/);
  assert.match(describeForAgent(installed), /these checks fail that passed before: test\. Making them pass/);
  assert.match(describeForReviewer(installed), /- deps\.txt line 1: `tool 1` → `tool 2` and `extra 1`/);
  assert.deepEqual(describeDependenciesForApprover(installed), [
    "Dependency line approved with the plan: deps.txt line 1: `tool 1` → `tool 2` and `extra 1`",
    `Installing it (${INSTALL}) also changed deps.lock (+2 −1)`,
    "A dependency was changed or removed, and Tickwright did not compare results with the old version: treat any statement that they stayed the same as unchecked",
  ]);
  assert.doesNotMatch(describeDependenciesForApprover({ ...installed, lines: [line(1, "tool 1", "tool 1\nextra 1")] }).join("\n"), /did not compare/, "an added dependency has no old version");

  assert.equal(await workspace.gitDiff(id), "", "nothing of it is the agent's change");
  await workspace.reclaimPaths(id, ["app.sh"]);
  fs.writeFileSync(path.join(root, "app.sh"), "grep -q 'tool 2' installed/list\n");
  assert.deepEqual(await workspace.changedFiles(id), ["app.sh"]);
  await workspace.prepareVerification(id, setup.image, setup.setupOutputs);
  const run = Object.entries(TOOLCHAIN.checks).map(([name, command]) => ({ name, command }));
  const verified = await workspace.verifyWorkspace(id, { ...TOOLCHAIN, image: setup.image }, { run, unavailable: [] });
  assert.equal(verified.passed, true, "verification has the new version");

  const published = await workspace.gitDiff(id, baseSha);
  assert.deepEqual(published.match(/^diff --git a\/(\S+)/gm).map((header) => header.split("a/")[1]), ["app.sh", "deps.lock", "deps.txt"]);
  // As publishing does: on a clean copy of the run's own commit.
  const clone = `${root}-publish`;
  t.after(() => fs.rmSync(clone, { recursive: true, force: true }));
  execFileSync("git", ["-c", "core.autocrlf=false", "clone", "-q", root, clone]);
  const inClone = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: clone });
  inClone("checkout", "-q", baseSha);
  fs.writeFileSync(`${clone}/.git/p.diff`, published);
  inClone("apply", "--index", ".git/p.diff");
  assert.equal(fs.readFileSync(path.join(clone, "deps.txt"), "utf8"), "tool 2\nextra 1\nother 1\n");

  await workspace.resetWorkspace(id);
  assert.equal(fs.readFileSync(path.join(root, "deps.txt"), "utf8"), "tool 2\nextra 1\nother 1\n", "a retry starts with the approved lines in place");
  assert.equal(git("rev-parse", "HEAD~1"), baseSha);
});

test("a file only the install makes is part of the change when it is named as a dependency file, and reported when it is not", { skip }, async (t) => {
  const command = "mkdir -p installed && cp deps.txt installed/list && echo x > new.lock && echo x > stray.txt && echo more >> notes.txt && echo '# tidied' >> deps.txt && touch installed/fresh";
  const { id, root, result } = await install(t, { lines: [line(2, "other 1", "")], toolchain: { updateDependencies: ["sh", "-c", command] } });
  assert.deepEqual(result.installed.files.map(({ file }) => file), ["deps.txt", "new.lock"]);
  assert.deepEqual(result.installed.leftOut, ["notes.txt", "stray.txt"], "what the plain setup makes as well (installed/) is not reported");
  assert.deepEqual(result.installed.rewritten, ["deps.txt"]);
  assert.deepEqual(result.installed.broken, []);
  assert.ok(result.installed.old, "a removed dependency has an old version too");
  assert.match(describeForAgent(result.installed), /call finish with status done without changing a file/);
  assert.match(describeDependenciesForApprover(result.installed).join("\n"), /changed more in deps\.txt than the approved lines[\s\S]*not in this change: notes\.txt, stray\.txt/);
  assert.equal(fs.readFileSync(path.join(root, "notes.txt"), "utf8"), "notes\n");
  assert.equal(await workspace.gitDiff(id), "");
});

test("an install that cannot work stops with its reason, and never with half of it in place", { skip }, async (t) => {
  const failed = async (input) => (await install(t, { ...input, setUpFirst: false })).result.failed;
  const [missing, viaSetup, undone, leaked, notDependency, moved, none] = await Promise.all([
    failed({ lines: [line(1, "tool 1", "missing 1")] }),
    failed({ lines: [line(1, "tool 1", "tool 2")], toolchain: { updateDependencies: undefined, setup: ["sh", "-c", "mkdir -p installed; cp deps.txt installed/list; sed 's/$/ sha/' deps.txt | cmp - deps.lock"] } }),
    failed({ lines: [line(1, "tool 1", "tool 2")], toolchain: { updateDependencies: ["sh", "-c", "printf 'tool 1\\nother 1\\n' > deps.txt"] } }),
    failed({ lines: [line(1, "tool 1", "tool 2")], secrets: { TOKEN: "very-secret-token" }, toolchain: { updateDependencies: ["sh", "-c", 'echo "https://$TOKEN@host" >> deps.lock'] } }),
    failed({ lines: [line(1, "notes", "changed", "notes.txt")] }),
    failed({ lines: [line(1, "tool 9", "tool 2")] }),
    failed({ lines: [line(1, "tool 1", "tool 2")], toolchain: { updateDependencies: undefined, setup: null, checks: { list: ["true"] } } }),
  ]);
  assert.match(missing, /no such package: missing/);
  assert.match(viaSetup, /It is the setup command; .* set toolchain\.updateDependencies/);
  assert.match(undone, /put the approved lines back/);
  assert.match(leaked, /wrote one of the repository's secrets/);
  assert.doesNotMatch(leaked, /very-secret-token/);
  assert.match(notDependency, /notes\.txt is not a dependency file a plan may change/);
  assert.match(moved, /not the one the plan names/);
  assert.match(none, /no setup command and no toolchain\.updateDependencies/);
});

const images = () => execFileSync("docker", ["images", "--format", "{{.Repository}}"], { encoding: "utf8" });
const containers = () => execFileSync("docker", ["ps", "-a", "--format", "{{.Names}}"], { encoding: "utf8" });

// Limitation 135.
test("the old version runs the same command as the change, starts clean each time, and nothing on it reaches the change", { skip }, async (t) => {
  const { id, root, result } = await install(t, { lines: [line(1, "tool 1", "tool 2")] });
  const { installed, setup } = result;
  const chain = { ...TOOLCHAIN, image: setup.image };
  const secrets = { TOKEN: "s3cret-value" };
  await workspace.startSandbox(id, chain, null, secrets);
  t.after(() => workspace.stopSandbox(id));
  const { side, stop } = oldVersionFor(id, chain, installed.old, null, secrets, null);
  t.after(stop);

  const list = "head -1 installed/list; cat probe.txt; echo $TOKEN";
  fs.writeFileSync(path.join(root, "probe.txt"), "probe\n");
  const first = await side.run(list, ["probe.txt"], 60_000);
  assert.deepEqual([first.old.output.trim(), first.now.output.trim()], ["tool 1\nprobe\n***", "tool 2\nprobe\n***"], "each has its own package, and secrets are masked");
  await side.run("echo broken > app.sh; echo broken > installed/list; echo x > made.txt; rm -f deps.txt", [], 60_000);
  await workspace.resetWorkspace(id);
  const again = await side.run("cat installed/list deps.txt app.sh; ls", [], 60_000);
  assert.match(again.old.output, /^tool 1\nother 1\ntool 1\nother 1\ngrep -q/, "an earlier command leaves nothing on the old side");
  assert.doesNotMatch(again.old.output, /made\.txt|probe\.txt/);
  const offline = await side.run("python -c 'import socket; socket.create_connection((\"1.1.1.1\", 53), 3)'", [], 60_000);
  assert.notEqual(offline.old.exitCode, 0, "no network on the old side");
  await stop();
  assert.doesNotMatch(containers(), new RegExp(`agent-sandbox-${id}-before`));

  // Verification repeats them on the change as it is now, in new containers.
  await workspace.resetWorkspace(id);
  await workspace.reclaimPaths(id, ["app.sh"]);
  fs.writeFileSync(path.join(root, "app.sh"), "echo final\n");
  const repeated = await repeatComparisons(
    id, chain, installed.old,
    { made: [{ command: "head -1 installed/list", files: [] }, { command: "tail -1 installed/list", files: [] }, { command: "cat probe.txt", files: ["probe.txt"] }, { command: "sh app.sh", files: [] }] },
    setup.setupOutputs, null, secrets, async () => {},
  );
  assert.deepEqual(repeated.map(({ same, gone }) => [same, gone]), [[false, undefined], [true, undefined], [undefined, ["probe.txt"]], [false, undefined]]);
  assert.equal(repeated[3].now.output, "final", "the final change, not what the agent had when it compared");
  assert.deepEqual(await workspace.changedFiles(id), ["app.sh"]);
  const review = describeComparisonsForReviewer(repeated);
  assert.match(review, /head -1 installed\/list\n {2}old version gave: tool 1\n {2}this change gives: tool 2/);
  assert.match(review, /tail -1 installed\/list\n {2}both gave: other 1/);
  const notes = describeDependenciesForApprover(installed, repeated).join("\n");
  assert.match(notes, /different result: head -1 installed\/list → 1 of 1 lines differ: old: tool 1 → new: tool 2/);
  assert.match(notes, /same result: tail -1 installed\/list/);
  assert.doesNotMatch(notes, /did not compare/);
  assert.match(describeDependenciesForApprover(installed, [], "Only a build tool.").join("\n"), /did not compare[\s\S]*The agent's reason: Only a build tool\./);
  assert.match(describeComparisonsForReviewer([]), /none was made on this change\. .*unchecked/);

  assert.match(images(), new RegExp(`agent-env-${id}-before`));
  await workspace.removeWorkspace(id);
  assert.doesNotMatch(images(), new RegExp(id));
  assert.equal(fs.existsSync(`${root}-before`), false, "removed with the run");
});

test("an added dependency keeps no old version", { skip }, async (t) => {
  const { root, result } = await install(t, { lines: [line(1, "tool 1", "tool 1\nextra 1")] });
  assert.equal(result.installed.old, undefined);
  assert.equal(fs.existsSync(`${root}-before`), false);
  assert.doesNotMatch(describeForAgent(result.installed), /compare_versions/);
});
