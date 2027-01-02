const assert = require("node:assert/strict");
const test = require("node:test");

const {
  describeEnvironment,
  describeToolchain,
  isTestFile,
  parseVerificationConfig,
  resolveToolchain,
  selectChecks,
} = require("../dist/services/toolchain");
const { parseJsonc } = require("../dist/services/toolchain/devcontainer");
const { config } = require("../dist/config");
const { UNBUILT_IMAGE } = require("../dist/services/toolchain");

/** An in-memory repository: { "path": "content" }. */
const repo = (files) => (file) => files[file];
const resolve = (files, verificationConfig = {}) => resolveToolchain(repo(files), verificationConfig);

const NODE_ENVIRONMENT = {
  toolchain: {
    image: "node:20-bookworm",
    setup: ["npm", "ci", "--ignore-scripts"],
    checks: { test: ["npm", "test"] },
    protectedPaths: ["package.json", "package-lock.json"],
  },
};

test("with nothing defined, any project gets the default image and no checks", () => {
  for (const files of [{ "pom.xml": "<project/>" }, { "composer.json": "{}" }, { "main.c": "" }, {}]) {
    const { toolchain, source, notes } = resolve(files);
    assert.equal(source, "default");
    assert.equal(toolchain.image, config.executionDefaultImage);
    assert.equal(toolchain.setup, null);
    assert.deepEqual(toolchain.checks, {});
    assert.deepEqual(toolchain.env, {});
    assert.ok(notes.some((note) => /no checks are configured/.test(note)));
  }
  assert.match(describeToolchain(resolve({}).toolchain), /checks: none available/);
});

test("the repository's configuration is used as configured", () => {
  const { toolchain, source, notes } = resolve({ "package.json": "{}" }, NODE_ENVIRONMENT);
  assert.equal(source, "configured");
  assert.equal(toolchain.image, "node:20-bookworm");
  assert.deepEqual(toolchain.setup, ["npm", "ci", "--ignore-scripts"]);
  assert.deepEqual(toolchain.checks, { test: ["npm", "test"] });
  assert.deepEqual(toolchain.protectedPaths, ["package.json", "package-lock.json"]);
  assert.deepEqual(notes, []);
});

const DEVCONTAINER = `{
  // The project's own environment.
  "image": "mcr.microsoft.com/devcontainers/php:8.3",
  "features": { "ghcr.io/devcontainers/features/node:1": {} },
  "containerEnv": { "APP_ENV": "testing", "PATH": "\${containerEnv:PATH}:/extra" },
  "onCreateCommand": "composer install --no-interaction",
  "postCreateCommand": { "assets": ["npm", "ci"], "url": "echo 'http://x/*y*/'" }, /* trailing comma: */
}`;

test("the project's devcontainer gives the image, env and setup, and reports what it skipped", () => {
  const { toolchain, source, reason, notes } = resolve({ ".devcontainer/devcontainer.json": DEVCONTAINER });
  assert.equal(source, "devcontainer");
  assert.match(reason, /built from the project's \.devcontainer\/devcontainer\.json/, "features need a build");
  assert.equal(toolchain.image, UNBUILT_IMAGE);
  assert.deepEqual(toolchain.build, { config: ".devcontainer/devcontainer.json", inputs: [".devcontainer/devcontainer.json"] });
  const plain = resolve({ ".devcontainer.json": '{ "image": "mcr.microsoft.com/devcontainers/php:8.3" }' }).toolchain;
  assert.equal(plain.image, "mcr.microsoft.com/devcontainers/php:8.3", "a plain image is used as it is");
  assert.equal(plain.build, undefined);
  assert.equal(toolchain.env.APP_ENV, "testing");
  assert.equal(toolchain.env.PATH, undefined, "variables need a running dev container");
  assert.deepEqual(toolchain.setup, [
    "sh",
    "-c",
    "composer install --no-interaction && npm ci && echo 'http://x/*y*/'",
  ]);
  assert.ok(notes.some((note) => /containerEnv\.PATH was not applied/.test(note)));
});

test("configuration wins over the devcontainer field by field", () => {
  const configured = resolve(
    { ".devcontainer.json": '{ "image": "python:3.12", "postCreateCommand": "pip install -e ." }' },
    { toolchain: { checks: { test: ["pytest", "-q"] } } },
  );
  assert.equal(configured.source, "devcontainer", "no configured image: the project's is used");
  assert.deepEqual(configured.toolchain.setup, ["sh", "-c", "pip install -e ."]);
  assert.deepEqual(configured.toolchain.checks, { test: ["pytest", "-q"] });

  const image = resolve({ ".devcontainer.json": '{ "image": "python:3.12" }' }, { toolchain: { image: "python:3.13" } });
  assert.equal(image.source, "configured");
  assert.equal(image.toolchain.image, "python:3.13");
});

test("a devcontainer's Dockerfile is built, with paths relative to devcontainer.json", () => {
  const { toolchain, source, reason } = resolve({
    ".devcontainer/devcontainer.json": '{ "build": { "dockerfile": "Dockerfile", "context": "..", "args": { "V": "1" } }, "postCreateCommand": "make deps" }',
  });
  assert.equal(source, "devcontainer");
  assert.match(reason, /built from the project's \.devcontainer\/devcontainer\.json/);
  assert.deepEqual(toolchain.build, {
    config: ".devcontainer/devcontainer.json",
    inputs: [".devcontainer/devcontainer.json", ".devcontainer/Dockerfile", "."],
  });
  assert.equal(toolchain.image, UNBUILT_IMAGE);
  assert.deepEqual(toolchain.setup, ["sh", "-c", "make deps"]);
  assert.match(describeEnvironment(toolchain, [], false), /Image: built from the project's \.devcontainer\/devcontainer\.json/);

  const legacy = resolve({ ".devcontainer/devcontainer.json": '{ "dockerFile": "Dockerfile" }' }).toolchain.build;
  assert.deepEqual(legacy.inputs, [".devcontainer/devcontainer.json", ".devcontainer/Dockerfile", ".devcontainer"], "context defaults to its folder");

  const local = resolve({ ".devcontainer/devcontainer.json": '{ "image": "alpine:3.20", "features": { "./tools": {} } }' }).toolchain.build;
  assert.deepEqual(local.inputs, [".devcontainer/devcontainer.json", ".devcontainer/tools"], "a local feature is an input");

  const noBase = resolve({ ".devcontainer/devcontainer.json": '{ "features": { "./tools": {} } }' });
  assert.equal(noBase.toolchain.build, undefined, "features alone have nothing to build on");

  const configured = resolve({ ".devcontainer.json": '{ "build": { "dockerfile": "Dockerfile" } }' }, { toolchain: { image: "python:3.13" } });
  assert.equal(configured.toolchain.image, "python:3.13", "a configured image wins and nothing is built");
  assert.equal(configured.toolchain.build, undefined);
});

const COMPOSE_DEVCONTAINER =
  '{ "dockerComposeFile": ["compose.yml", "compose.override.yml"], "service": "app", "runServices": ["app", "db", "cache", "worker", "Bad_Name"] }';
const COMPOSE = [
  "services:",
  "  app:",
  "    build: { context: .., dockerfile: .devcontainer/Dockerfile }",
  "    environment:",
  "      - APP_MODE=test",
  "      - DATABASE_URL=postgres://postgres:${PG_PW:-secret}@db/app",
  "      - FROM_HOST",
  "  db:",
  "    image: postgres:16-alpine",
  '    environment: { POSTGRES_PASSWORD: "${PG_PW:-secret}", COST: "$$5", HOST_VALUE: "${HOME}" }',
  '    healthcheck: { test: ["CMD-SHELL", "pg_isready -U postgres"] }',
  "  cache:",
  "    image: redis:7",
  '    healthcheck: { test: ["CMD", "redis-cli", "ping"] }',
  "  worker:",
  "    build: .",
  "  Bad_Name:",
  "    image: busybox",
  "  docs:",
  "    image: nginx",
].join("\n");

test("a Compose devcontainer builds its service and starts the others beside the run", () => {
  const { toolchain, source, notes } = resolve({
    ".devcontainer/devcontainer.json": COMPOSE_DEVCONTAINER,
    ".devcontainer/compose.yml": COMPOSE,
    ".devcontainer/compose.override.yml": "services:\n  cache:\n    image: redis:7-alpine\n",
  });
  assert.equal(source, "devcontainer");
  assert.deepEqual(toolchain.build.inputs, [
    ".devcontainer/devcontainer.json",
    ".devcontainer/compose.yml",
    ".devcontainer/compose.override.yml",
    ".",
    ".devcontainer/Dockerfile",
  ]);
  assert.deepEqual(toolchain.env, { APP_MODE: "test", DATABASE_URL: "postgres://postgres:secret@db/app" });
  assert.deepEqual(
    toolchain.services,
    [
      { name: "db", image: "postgres:16-alpine", env: { POSTGRES_PASSWORD: "secret", COST: "$5" }, ready: ["sh", "-c", "pg_isready -U postgres"] },
      { name: "cache", image: "redis:7-alpine", ready: ["redis-cli", "ping"] },
    ],
    "runServices limits them; the override file wins; only defaults fill variables",
  );
  for (const expected of [/app environment FROM_HOST was not applied/, /db environment HOST_VALUE was not applied/, /worker was not started/, /Bad_Name \(busybox\) was not started/])
    assert.ok(notes.some((note) => expected.test(note)), `${expected} in ${notes.join("; ")}`);

  const configured = resolve(
    { ".devcontainer/devcontainer.json": COMPOSE_DEVCONTAINER, ".devcontainer/compose.yml": COMPOSE, ".devcontainer/compose.override.yml": "" },
    { toolchain: { services: [{ name: "pg", image: "postgres:16" }] } },
  );
  assert.deepEqual(configured.toolchain.services, [{ name: "pg", image: "postgres:16" }], "configured services replace Compose's");
});

test("a devcontainer that would build from outside the repository is not built", () => {
  const compose = (yaml) => ({ ".devcontainer/devcontainer.json": '{ "dockerComposeFile": "c.yml", "service": "app" }', ".devcontainer/c.yml": yaml });
  const cases = {
    "context outside": { ".devcontainer/devcontainer.json": '{ "build": { "dockerfile": "Dockerfile", "context": "../.." } }' },
    "build options": { ".devcontainer/devcontainer.json": '{ "build": { "dockerfile": "Dockerfile", "options": ["--secret", "id=k,src=/etc/shadow"] } }' },
    "compose file outside": { ".devcontainer/devcontainer.json": '{ "dockerComposeFile": "../../compose.yml", "service": "app" }' },
    "compose context outside": compose("services:\n  app:\n    build: ../../..\n"),
    "compose build secrets": compose("services:\n  app:\n    build: { context: ., secrets: [k] }\n"),
    "compose include": compose("include: [../../x.yml]\nservices: {}\n"),
    "missing service": compose("services:\n  web:\n    image: nginx\n"),
    "compose build cache": compose("services:\n  app:\n    build: { context: ., cache_from: [type=local,src=/home] }\n"),
    "compose env_file outside": compose("services:\n  app:\n    image: alpine\n  db:\n    image: postgres\n    env_file: ../../../etc/env\n"),
    "compose extends outside": compose("services:\n  app:\n    image: alpine\n  db:\n    extends: { file: /etc/compose.yml, service: x }\n"),
    "local feature outside": { ".devcontainer/devcontainer.json": '{ "image": "alpine:3.20", "features": { "../../feature": {} } }' },
  };
  for (const [name, files] of Object.entries(cases)) {
    const { toolchain, notes } = resolve(files);
    assert.equal(toolchain.build, undefined, name);
    assert.equal(toolchain.services, undefined, name);
    assert.ok(notes.some((note) => /so the devcontainer was not built/.test(note)), `${name}: ${notes.join("; ")}`);
  }
  assert.equal(resolve(cases["local feature outside"]).toolchain.image, "alpine:3.20", "its plain image is still used");
  assert.equal(resolve(cases["context outside"]).toolchain.image, config.executionDefaultImage);
});

test("a devcontainer that can't be used falls back to the default image and says why", () => {

  const broken = resolve({ ".devcontainer.json": "{ not json" });
  assert.equal(broken.source, "default");
  assert.ok(broken.notes.some((note) => /could not be parsed/.test(note)));

  const unsafe = resolve({ ".devcontainer.json": '{ "image": "--privileged" }' });
  assert.equal(unsafe.toolchain.image, config.executionDefaultImage);
  assert.ok(unsafe.notes.some((note) => /not a valid image reference/.test(note)));
});

test("JSONC parsing keeps comment-like text and commas inside strings", () => {
  assert.deepEqual(parseJsonc('{ "a": "x // y", "b": "/* z */", "c": "1,}", }'), { a: "x // y", b: "/* z */", c: "1,}" });
  assert.deepEqual(parseJsonc('[1, 2, /* three */ ]'), [1, 2]);
  assert.deepEqual(parseJsonc('{ "q": "say \\"hi\\" // not a comment" }'), { q: 'say "hi" // not a comment' });
});

test("invalid configuration is rejected as non-retryable", () => {
  const rejects = (verificationConfig, pattern) =>
    assert.throws(
      () => parseVerificationConfig(verificationConfig),
      (error) => error.name === "NonRetryableError" && pattern.test(error.message),
    );
  rejects({ toolchain: { image: "Bad Image!" } }, /invalid image reference/);
  rejects({ toolchain: { image: "--privileged" } }, /invalid image reference/);
  rejects({ toolchain: { testFilePatterns: ["(unclosed"] } }, /invalid regular expression/);
  rejects({ toolchain: { env: { "has-dash": "x" } } }, /toolchain\.env/);
  rejects({ toolchain: { preset: "node" } }, /Unrecognized key/);
  rejects({ unknown: true }, /Unrecognized key/);
  rejects({ toolchain: { services: [{ name: "DB", image: "postgres:16" }] } }, /toolchain\.services\.0\.name/);
  rejects({ toolchain: { services: [{ name: "db", image: "--privileged" }] } }, /invalid image reference/);
  rejects({ toolchain: { services: [{ name: "db", image: "a:1" }, { name: "db", image: "b:1" }] } }, /service names must be unique/);
  assert.deepEqual(parseVerificationConfig(null), {}, "no configuration is valid");
});

test("selected checks that the repository lacks are unavailable, not failed", () => {
  const { toolchain } = resolve({}, { toolchain: { checks: { build: ["make"], test: ["make", "test"] } } });
  assert.deepEqual(selectChecks(toolchain, {}).run.map((check) => check.name), ["build", "test"]);
  const selected = selectChecks(toolchain, { scripts: ["test", "lint"] });
  assert.deepEqual(selected.run, [{ name: "test", command: ["make", "test"] }]);
  assert.deepEqual(selected.unavailable, ["lint"]);
});

test("the plan says whether checks, discovery or nothing will verify the change", () => {
  const { planVerification } = require("../dist/services/toolchain");
  const configured = { toolchain: { checks: { test: ["make", "test"] } } };
  assert.equal(planVerification(resolve({}, configured).toolchain, configured, 3), "checks");
  assert.equal(planVerification(resolve({}).toolchain, {}, 3), "discovery", "no checks yet: discovery proposes them");
  assert.equal(planVerification(resolve({}).toolchain, {}, 0), "none", "discovery is off");
  const missing = { ...configured, scripts: ["lint"] };
  assert.equal(planVerification(resolve({}, missing).toolchain, missing, 3), "none", "only missing checks selected, and discovery does not run");
});

test("the agent is told the image and each check's command, or how to find them", () => {
  const { describeEnvironment } = require("../dist/services/toolchain");
  const { toolchain } = resolve({}, { toolchain: { image: "python:3.12", language: "Python", checks: { test: ["pytest", "-q"] } } });
  assert.equal(
    describeEnvironment(toolchain, selectChecks(toolchain, {}).run, true),
    "Language: Python\nImage: python:3.12\nChecks:\n- test: pytest -q",
  );
  const bare = resolve({}).toolchain;
  assert.match(describeEnvironment(bare, [], true), /none are configured.*use run_command/);
  assert.doesNotMatch(describeEnvironment(bare, [], false), /run_command/, "single-shot mode has no commands");
  assert.match(
    describeEnvironment(toolchain, selectChecks(toolchain, {}).run, true, ["test"]),
    /\nAlready failing before your change, on the unmodified code: test\. A failure there is not caused by you/,
  );
  const services = [{ name: "db", image: "postgres:16", env: { POSTGRES_PASSWORD: "test" }, ready: ["pg_isready"] }];
  const withDb = resolve({}, { toolchain: { services } }).toolchain;
  assert.deepEqual(withDb.services, services);
  assert.match(describeEnvironment(withDb, [], true), /\nServices, reachable by name from setup, checks and commands: db \(postgres:16\)\n/);
  assert.equal(resolve({}).toolchain.services, undefined, "no services unless configured");
});

test("containers get the repository's resource limits, else the defaults", () => {
  const { limitArgs } = require("../dist/services/workspaceService");
  assert.deepEqual(limitArgs(null), ["--cpus", "2", "--memory", "2048m", "--pids-limit", "256"]);
  assert.deepEqual(
    limitArgs({ sandboxCpus: 4, sandboxMemoryMb: 8192, sandboxMaxProcesses: 1024, maxChangedFiles: 20 }),
    ["--cpus", "4", "--memory", "8192m", "--pids-limit", "1024"],
  );
});

test("the PR body says which checks ran, and when none did", () => {
  const { describeVerification } = require("../dist/services/workspaceService");
  const verified = describeVerification({
    checksRun: 2,
    results: [
      { script: "typecheck", passed: true, unavailable: true, output: "" },
      { script: "lint", passed: true, output: "" },
      { script: "test", passed: true, output: "" },
    ],
  });
  assert.match(verified, /^Checks passed: lint, test\./);
  assert.match(verified, /Not available in this repository: typecheck\./);

  assert.match(describeVerification({ checksRun: 0, results: [] }), /\*\*Unverified:\*\*/);
  assert.match(describeVerification(null), /\*\*Unverified:\*\*/, "no metadata proves nothing");
  assert.match(
    describeVerification({ passed: true, results: [{ script: "test", passed: true, output: "" }] }),
    /^Checks passed: test\./,
    "artifacts from before toolchains",
  );

  const objected = describeVerification({
    checksRun: 1,
    results: [{ script: "test", passed: true, output: "" }],
    reviewObjections: ["NextRun is\n unchanged"],
  });
  assert.match(objected, /^\*\*The reviewer objected to this change\.\*\*/, "objections come first");
  assert.match(objected, /^- NextRun is unchanged$/m);
  assert.match(objected, /Checks passed: test\./);

  const late = describeVerification({ checksRun: 1, results: [{ script: "test", passed: true, output: "" }], reviewObjections: ["Loops on zero"], unfinished: "The token budget ran out in attempt 3." });
  assert.match(late, /^\*\*The reviewer objected to this change\.\*\* The token budget ran out in attempt 3\. Check these points/, "an earlier attempt's change says why it is shown");

  const before = describeVerification({
    checksRun: 2,
    results: [
      { script: "lint", passed: true, output: "" },
      { script: "test", passed: false, failingBefore: true, output: "1 failing" },
    ],
  });
  assert.match(before, /^Checks passed: lint\.\n\*\*Already failing before this change:\*\* test\. It failed on the unmodified code too/);
  assert.match(
    describeVerification({ checksRun: 1, results: [{ script: "test", passed: false, failingBefore: true, output: "" }] }),
    /^No check passed\.\n\*\*Already failing before this change:\*\* test\./,
    "an already-failing check is never reported as passed",
  );
});

test("the plan and PR say when no test reaches the changed code", () => {
  const { testCoverage, describeTestCoverage } = require("../dist/services/toolchain");
  const { describeVerification } = require("../dist/services/workspaceService");
  const { toolchain } = resolve({});
  const coverage = testCoverage(toolchain, ["pkg/parse.go", "pkg/parse_test.go", "app/report.py", "tests/test_misc.py"], ["app/report.py"]);
  assert.deepEqual(coverage, { testFiles: 2, untested: ["app/report.py"] });
  assert.match(describeTestCoverage(coverage), /^\*\*No existing test reaches this file, as far as the plan could tell:\*\* app\/report\.py\./);
  assert.equal(describeTestCoverage({ testFiles: 3, untested: [] }), "");
  assert.equal(describeTestCoverage(undefined), "", "artifacts from before coverage");
  assert.match(describeTestCoverage(testCoverage(toolchain, ["a.rs"], ["a.rs"])), /^\*\*No tests:\*\*/);

  const passed = { checksRun: 1, results: [{ script: "test", passed: true, output: "" }] };
  assert.match(describeVerification({ ...passed, testCoverage: coverage }), /Checks passed: test\.\n\*\*No existing test reaches this file/);
  assert.doesNotMatch(describeVerification({ checksRun: 0, results: [], testCoverage: coverage }), /No existing test/, "Unverified already says it");
});

test("verification does not block on a check that already failed before the change", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const { verifyWorkspace, workspacePath } = require("../dist/services/workspaceService");
  const id = `verify-test-${process.pid}`;
  const dir = workspacePath(id);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const toolchain = { image: "node:20-bookworm", env: {} };
  const check = (name, script) => ({ name, command: ["sh", "-c", script] });

  const tolerated = await verifyWorkspace(
    id,
    toolchain,
    { run: [check("test", "echo old failure; exit 1"), check("lint", "echo fine")], unavailable: [] },
    ["test"],
  );
  assert.equal(tolerated.passed, true);
  assert.deepEqual(
    tolerated.results.map(({ script, passed, failingBefore }) => ({ script, passed, failingBefore })),
    [
      { script: "test", passed: false, failingBefore: true },
      { script: "lint", passed: true, failingBefore: undefined },
    ],
    "the failure is recorded and the next check still runs",
  );

  // Row 113: the agent's other test commands are evidence only; one that fails is reported, the next still runs.
  const evidence = await verifyWorkspace(id, toolchain, { run: [{ ...check("agent's test (other)", "exit 1"), optional: true }, check("lint", "true")], unavailable: [] });
  assert.equal(evidence.passed, true, "an optional check never blocks");
  assert.deepEqual(evidence.results.map(({ script, passed, failingBefore }) => ({ script, passed, failingBefore })), [
    { script: "agent's test (other)", passed: false, failingBefore: undefined },
    { script: "lint", passed: true, failingBefore: undefined },
  ]);
  const { describeChecksRun } = require("../dist/services/agentGraph/executionGraph");
  assert.equal(describeChecksRun(evidence), "- agent's test (other): failed\n- lint: passed", "the reviewer sees it failed, so it is no evidence");
  assert.equal(
    describeChecksRun(evidence, { lint: ["sh", "-c", "make lint && make types"], unused: ["x"] }),
    "- agent's test (other): failed\n- lint (make lint && make types): passed",
    "the reviewer sees what each of the project's checks runs",
  );

  const { describeUnprovenTestsForReviewer } = require("../dist/services/agentGraph/executionGraph");
  assert.equal(describeUnprovenTestsForReviewer(evidence), "", "nothing is said when every changed test was proven");
  assert.match(describeUnprovenTestsForReviewer({ ...evidence, unprovenTests: ["t/a"] }), /not seen to fail on the old code: t\/a\..*It is an issue when the new result is now checked less exactly/, "a doubt reaches the reviewer, to judge");

  const broken = await verifyWorkspace(id, toolchain, { run: [check("lint", "exit 2"), check("test", "true")], unavailable: [] }, ["test"]);
  assert.equal(broken.passed, false, "a check that passed before still blocks");
  assert.deepEqual(broken.results.map((result) => result.script), ["lint"]);

  // Fails the first time only: the marker file survives between the two runs.
  const flaky = await verifyWorkspace(
    id,
    toolchain,
    { run: [check("test", "if [ -f .ran ]; then echo second; else touch .ran; echo first; exit 1; fi"), check("lint", "true")], unavailable: [] },
  );
  assert.equal(flaky.passed, true, "a check that passes when run again does not block");
  assert.deepEqual(
    flaky.results.map(({ script, passed, flaky }) => ({ script, passed, flaky })),
    [
      { script: "test", passed: true, flaky: true },
      { script: "lint", passed: true, flaky: undefined },
    ],
  );
  assert.match(flaky.results[0].output, /First run failed:[\s\S]*Second run passed:[\s\S]*second/);

  // Row 86: a round's finding tests run in one verification per state, each judged on its own.
  const all = await verifyWorkspace(id, toolchain, { run: [check("finding test 1", "exit 1"), check("finding test 2", "true"), check("finding test 3", "exit 3")], unavailable: [] }, [], undefined, null, {}, true);
  assert.equal(all.passed, false);
  assert.deepEqual(all.results.map(({ script, passed }) => ({ script, passed })), [
    { script: "finding test 1", passed: false },
    { script: "finding test 2", passed: true },
    { script: "finding test 3", passed: false },
  ], "every command runs after one fails, in order");
});

// Row 109: dynamic-csv #40 (fd068101) renamed V3__counts.sql to V101, and setup's target/classes copy of V3 failed all 3 verifications.
test("a file the change deletes is in its diff, and its copy in build output is removed, and nothing else is", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { execFileSync } = require("node:child_process");
  const { changes, gitDiff, removeStaleCopies, workspacePath } = require("../dist/services/workspaceService");
  const id = `stale-test-${process.pid}`;
  const dir = workspacePath(id);
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
  git("init", "-q");
  const v3 = "create table counts (id int);\n";
  const v1 = "create table a (id int);\n";
  write(".gitignore", "target/\nnode_modules/\n");
  write("src/main/resources/db/migration/V3__counts.sql", v3);
  write("src/main/resources/db/migration/V1__init.sql", v1);
  write("src/pkg/py.typed", "");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  // What a build made from the base commit, and files that only look like the deleted ones.
  write("target/classes/db/migration/V3__counts.sql", v3);
  write("target/classes/db/migration/V1__init.sql", v1);
  write("target/other/V3__counts.sql", v3);
  write("node_modules/dep/migration/V3__counts.sql", "create table counts (id bigint);\n");
  write("node_modules/other/py.typed", "");

  assert.deepEqual(await removeStaleCopies(id), [], "nothing is deleted while the change deletes nothing");
  fs.renameSync(path.join(dir, "src/main/resources/db/migration/V3__counts.sql"), path.join(dir, "src/main/resources/db/migration/V101__counts.sql"));
  fs.rmSync(path.join(dir, "src/pkg/py.typed"));
  assert.deepEqual(await removeStaleCopies(id), ["target/classes/db/migration/V3__counts.sql"]);
  // Row 110: `add -N .` staged deletions, so the reviewed and published diff never had one.
  const diff = await gitDiff(id);
  assert.match(diff, /^deleted file mode 100644\nindex \w+\.\.0+\n--- a\/src\/main\/resources\/db\/migration\/V3__counts\.sql$/m, "a renamed file's deletion is in the diff");
  assert.match(diff, /^\+\+\+ b\/src\/main\/resources\/db\/migration\/V101__counts\.sql$/m);
  assert.deepEqual((await changes(id)).map(({ status, file }) => `${status} ${file}`).sort(), ["A src/main/resources/db/migration/V101__counts.sql", "D src/main/resources/db/migration/V3__counts.sql", "D src/pkg/py.typed"]);
  for (const kept of ["target/classes/db/migration/V1__init.sql", "target/other/V3__counts.sql", "node_modules/dep/migration/V3__counts.sql", "node_modules/other/py.typed"])
    assert.ok(fs.existsSync(path.join(dir, kept)), `${kept}: not a copy of a deleted file, or in another directory`);

  // Row 119: a file seen by a diff and then removed stayed in the index and showed as deleted (catch2-2723 e70ba5c0).
  const listed = async () => (await changes(id)).map(({ status, file }) => `${status} ${file}`).sort();
  const before = await listed();
  write("tests/scratch.test", "x\n");
  assert.deepEqual(await listed(), [...before, "A tests/scratch.test"].sort());
  fs.rmSync(path.join(dir, "tests/scratch.test"));
  assert.deepEqual(await listed(), before, "a file created and then removed leaves no trace");
  assert.doesNotMatch(await gitDiff(id), /scratch\.test/);
  // What the agent stages itself is still part of the change.
  write("staged.txt", "x\n");
  git("add", "staged.txt");
  git("rm", "-q", "src/main/resources/db/migration/V1__init.sql");
  assert.deepEqual(await listed(), [...before, "A staged.txt", "D src/main/resources/db/migration/V1__init.sql"].sort());
});

test("Docker image changes run one at a time, and a failed one does not block the next", async () => {
  const { withImageLock } = require("../dist/services/workspaceService");
  const order = [];
  const step = (name, ms, fail) =>
    withImageLock(async () => {
      order.push(`${name} start`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      order.push(`${name} end`);
      if (fail) throw new Error(name);
      return name;
    });
  const results = await Promise.allSettled([step("commit", 30), step("rmi", 1, true), step("tag", 1)]);
  assert.deepEqual(order, ["commit start", "commit end", "rmi start", "rmi end", "tag start", "tag end"]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.equal(results[2].value, "tag");
});

test("the PR says which checks failed once and then passed", () => {
  const { describeVerification } = require("../dist/services/workspaceService");
  const text = describeVerification({
    checksRun: 2,
    results: [
      { script: "test", passed: true, flaky: true, output: "" },
      { script: "lint", passed: true, output: "" },
    ],
  });
  assert.match(text, /^Checks passed: test, lint\.\n\*\*Failed once, then passed:\*\* test\. This check/);
  assert.doesNotMatch(describeVerification({ checksRun: 1, results: [{ script: "test", passed: true, output: "" }] }), /Failed once/);
});

test("the agent is told git is missing only where the image has none (limitation 131)", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const { gitIsMissing, startSandbox, stopSandbox, workspacePath } = require("../dist/services/workspaceService");
  const id = `git-test-${process.pid}`;
  fs.mkdirSync(workspacePath(id), { recursive: true });
  t.after(() => fs.rmSync(workspacePath(id), { recursive: true, force: true }));
  for (const [image, missing] of [["nginx:1.27-alpine", true], ["node:20-bookworm", false]]) {
    await startSandbox(id, { image, env: {} });
    try {
      assert.equal(await gitIsMissing(id), missing, image);
    } finally {
      await stopSandbox(id);
    }
  }
});

test("checks reach the run's services by name, and nothing else", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const {
    execInSandbox,
    removeEnvironmentSnapshot,
    removeServices,
    setupWorkspace,
    startSandbox,
    stopSandbox,
    verifyWorkspace,
    workspacePath,
  } = require("../dist/services/workspaceService");
  const id = `services-test-${process.pid}`;
  const dir = workspacePath(id);
  fs.mkdirSync(dir, { recursive: true });
  t.after(async () => {
    await removeServices(id);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const toolchain = {
    image: "node:20-bookworm",
    env: {},
    services: [{ name: "web", image: "nginx:1.27-alpine", ready: ["wget", "-q", "-O", "/dev/null", "http://localhost"] }],
  };
  const check = (name, script) => ({ name, command: ["sh", "-c", script] });

  const result = await verifyWorkspace(id, toolchain, {
    run: [check("service", "curl -sf -m 10 http://web >/dev/null"), check("internet", "! curl -sf -m 5 https://example.com >/dev/null")],
    unavailable: [],
  });
  assert.equal(result.passed, true, result.results.map((r) => r.output).join("\n"));

  // Setup (on the bridge too, for package registries) and the agent's sandbox reach it the same way;
  // the baseline checks after setup are offline, as verification is.
  const setup = await setupWorkspace(id, { ...toolchain, setup: ["sh", "-c", "curl -sf -m 10 https://example.com >/dev/null"] }, [
    check("service", "curl -sf -m 10 http://web >/dev/null"),
    check("internet", "! curl -sf -m 5 https://example.com >/dev/null"),
  ]);
  assert.deepEqual(setup.baseline.map(({ check, passed }) => ({ check, passed })), [{ check: "service", passed: true }, { check: "internet", passed: true }]);
  await startSandbox(id, toolchain);
  try {
    assert.equal((await execInSandbox(id, ["curl", "-sf", "-m", "10", "http://web"], 30_000)).exitCode, 0);
    assert.notEqual((await execInSandbox(id, ["curl", "-sf", "-m", "5", "https://example.com"], 30_000)).exitCode, 0);
  } finally {
    await stopSandbox(id);
  }

  await removeEnvironmentSnapshot(id);
  await removeServices(id);
  const left = execFileSync("docker", ["ps", "-aq", "--filter", `label=agent.services=${id}`], { encoding: "utf8" }).trim();
  assert.equal(left, "", "service containers are removed");
  assert.notEqual(require("node:child_process").spawnSync("docker", ["network", "inspect", `agent-net-${id}`]).status, 0, "the network is removed");
});

test("a new environment cache replaces the repository's old one", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const { removeEnvironmentSnapshot, setupWorkspace, workspacePath } = require("../dist/services/workspaceService");
  const scope = `cache-test-${process.pid}`;
  const images = (...args) => execFileSync("docker", ["images", ...args], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  const run = async (id, setup) => {
    fs.mkdirSync(workspacePath(id), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workspacePath(id) });
    const result = await setupWorkspace(id, { image: "alpine:3.20", env: {}, setup: ["sh", "-c", setup] }, [], { cacheFor: scope });
    await removeEnvironmentSnapshot(id);
    fs.rmSync(workspacePath(id), { recursive: true, force: true });
    return result.cache;
  };
  t.after(() => {
    for (const image of images(`agent-cache-${scope}`, "--format", "{{.Repository}}:{{.Tag}}"))
      execFileSync("docker", ["rmi", "-f", image]);
  });

  assert.equal(await run(`${scope}-a`, "echo a > /a"), "built");
  assert.equal(await run(`${scope}-b`, "echo b > /b"), "built");
  assert.equal(images(`agent-cache-${scope}`, "-q").length, 1, "only the new cache is kept");
  assert.deepEqual(images("-q", "--filter", "dangling=true", "--filter", `label=agent.environment-cache=agent-cache-${scope}`), []);
});

// Row 108: #39's round fell back to the PR's first commit, whose environment had the old Maven, and no check could run (c6677524).
test("a round's setup that fails keeps what it fetched, runs the baseline, and never becomes the cache", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const { SetupFailedError, removeEnvironmentSnapshot, setupWorkspace, workspacePath } = require("../dist/services/workspaceService");
  const { describeEnvironment } = require("../dist/services/toolchain");
  const scope = `kept-test-${process.pid}`;
  const id = `${scope}-a`;
  fs.mkdirSync(workspacePath(id), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: workspacePath(id) });
  t.after(async () => {
    await removeEnvironmentSnapshot(id);
    fs.rmSync(workspacePath(id), { recursive: true, force: true });
  });
  const toolchain = { image: "alpine:3.20", env: {}, setup: ["sh", "-c", "echo tool > /opt/tool; echo SECRET=$SETUP_TOKEN; echo does not compile; exit 3"] };
  const checks = [{ name: "test", command: ["cat", "/opt/tool"] }];
  const options = { cacheFor: scope, secrets: { SETUP_TOKEN: "s3cr3t-value-123" } };

  await assert.rejects(setupWorkspace(id, toolchain, checks, options), SetupFailedError, "a root run still fails on it");
  const kept = await setupWorkspace(id, toolchain, checks, { ...options, keepFailedSetup: true });
  assert.match(kept.setupFailure, /does not compile/);
  assert.doesNotMatch(kept.setupFailure, /s3cr3t-value-123/, "setup secrets are masked");
  assert.deepEqual(kept.baseline.map(({ check, passed }) => ({ check, passed })), [{ check: "test", passed: true }], "the check runs with what setup fetched");
  assert.equal(kept.cache, "none");
  assert.equal(execFileSync("docker", ["images", "-q", `agent-cache-${scope}*`], { encoding: "utf8" }).trim(), "", "no cache was stored");
  assert.match(describeEnvironment({ ...toolchain, checks: {} }, checks, true, [], kept.setupFailure), /The setup command \(echo tool .+\) failed on this commit before your change[\s\S]*SECRET=\*\*\*\ndoes not compile$/);
});

test("setup falls back to the commits before a red one on its branch's own line, newest first, skipping merged branches' commits", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const { firstParents, workspacePath } = require("../dist/services/workspaceService");
  const id = `parents-test-${process.pid}`;
  const dir = workspacePath(id);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  for (const n of [1, 2]) git("commit", "-q", "--allow-empty", "-m", `c${n}`);
  git("checkout", "-q", "-b", "side");
  git("commit", "-q", "--allow-empty", "-m", "side");
  git("checkout", "-q", "main");
  git("commit", "-q", "--allow-empty", "-m", "c3");
  git("merge", "-q", "--no-ff", "-m", "merge side", "side");
  const subjects = (shas) => shas.map((sha) => git("log", "-1", "--format=%s", sha));

  assert.deepEqual(subjects(await firstParents(id, git("rev-parse", "HEAD"), 3)), ["c3", "c2", "c1"]);
  assert.deepEqual(subjects(await firstParents(id, git("rev-parse", "HEAD"), 1)), ["c3"]);
  assert.deepEqual(await firstParents(id, git("rev-parse", "HEAD"), 0), []);
});

test("the project's devcontainer is built with its features, and nothing reaches or runs on the host", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { execFileSync, spawnSync } = require("node:child_process");
  const { buildEnvironmentImage, SetupFailedError, workspacePath } = require("../dist/services/workspaceService");
  const id = `build-test-${process.pid}`;
  const scope = `build-scope-${process.pid}`;
  const dir = workspacePath(id);
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const images = () => execFileSync("docker", ["images", `agent-build-${scope}`, "--format", "{{.Repository}}:{{.Tag}}"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  process.env.SECRET_PROBE = "app-secret-value";
  t.after(() => {
    delete process.env.SECRET_PROBE;
    fs.rmSync(dir, { recursive: true, force: true });
    for (const image of images()) spawnSync("docker", ["rmi", "-f", image]);
  });
  execFileSync("git", ["init", "-q"], { cwd: (fs.mkdirSync(dir, { recursive: true }), dir) });
  write("hello.txt", "from the context\n");
  write(".devcontainer/Dockerfile", 'FROM alpine:3.20\nARG S\nCOPY hello.txt /hello.txt\nRUN echo "s=$S" >> /hello.txt\n');
  write(".devcontainer/devcontainer.json", JSON.stringify({
    build: { dockerfile: "Dockerfile", context: "..", args: { S: "${localEnv:SECRET_PROBE}" } },
    initializeCommand: "echo ran > initialize-ran.txt",
    features: { "ghcr.io/devcontainers/features/common-utils:2": { installZsh: false, installOhMyZsh: false } },
  }));
  const build = { config: ".devcontainer/devcontainer.json", inputs: [".devcontainer/devcontainer.json", ".devcontainer/Dockerfile", "."] };

  const image = await buildEnvironmentImage(id, scope, build);
  assert.match(image, new RegExp(`^agent-build-${scope}:[0-9a-f]{32}$`));
  assert.equal(execFileSync("docker", ["run", "--rm", image, "cat", "/hello.txt"], { encoding: "utf8" }), "from the context\ns=\n", "the app's environment is not the build's");
  assert.equal(spawnSync("docker", ["run", "--rm", image, "which", "jq"]).status, 0, "the feature is installed");
  assert.equal(fs.existsSync(path.join(dir, "initialize-ran.txt")), false, "initializeCommand does not run on the host");
  assert.equal(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: dir, encoding: "utf8" }).split("\n").filter((line) => line && !/hello\.txt|\.devcontainer\//.test(line)).length, 0, "nothing is written into the clone");
  assert.equal(await buildEnvironmentImage(id, scope, build), image, "an unchanged rebuild is the same image");

  // Compose: the main service's build, without starting anything.
  write(".devcontainer/devcontainer.json", JSON.stringify({ dockerComposeFile: "compose.yml", service: "app" }));
  write(".devcontainer/compose.yml", "services:\n  app:\n    build: { context: .., dockerfile: .devcontainer/Dockerfile }\n    command: sleep infinity\n  db:\n    image: postgres:16-alpine\n");
  const composed = await buildEnvironmentImage(id, scope, { config: ".devcontainer/devcontainer.json", inputs: [".devcontainer/compose.yml", ".", ".devcontainer/Dockerfile"] });
  assert.match(execFileSync("docker", ["run", "--rm", composed, "cat", "/hello.txt"], { encoding: "utf8" }), /from the context/);

  write(".devcontainer/devcontainer.json", JSON.stringify({ build: { dockerfile: "Dockerfile" } }));
  write(".devcontainer/Dockerfile", "FROM alpine:3.20\nRUN echo broken-step-output && exit 3\n");
  await assert.rejects(
    buildEnvironmentImage(id, scope, { config: ".devcontainer/devcontainer.json", inputs: [".devcontainer/Dockerfile"] }),
    (error) => error instanceof SetupFailedError && /broken-step-output/.test(error.message),
  );
});

test("test secrets reach every check (baseline, sandbox, verification), never setup or the snapshot, and are masked", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const { execInSandbox, removeEnvironmentSnapshot, setupWorkspace, startSandbox, stopSandbox, verifyWorkspace, workspacePath } = require("../dist/services/workspaceService");
  const id = `test-secrets-${process.pid}`;
  fs.mkdirSync(workspacePath(id), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: workspacePath(id) });
  t.after(async () => {
    await stopSandbox(id);
    await removeEnvironmentSnapshot(id);
    fs.rmSync(workspacePath(id), { recursive: true, force: true });
  });
  const value = "test-secret-value-42";
  const testSecrets = { PAYMENTS_TEST_KEY: value };
  const sh = (script) => ["sh", "-c", script];
  const check = { name: "test", command: sh(`test "$PAYMENTS_TEST_KEY" = ${value} && echo "key is $PAYMENTS_TEST_KEY"`) };
  const toolchain = { image: "alpine:3.20", env: {}, setup: sh('test -z "$PAYMENTS_TEST_KEY"') };

  const setup = await setupWorkspace(id, toolchain, [check], { testSecrets });
  assert.deepEqual(setup.baseline.map(({ passed }) => passed), [true], setup.baseline[0]?.output);
  assert.match(setup.baseline[0].output, /key is \*\*\*/);
  assert.doesNotMatch(setup.baseline[0].output, new RegExp(value));
  const snapshot = execFileSync("docker", ["image", "inspect", "--format", "{{json .Config.Env}}", setup.image], { encoding: "utf8" });
  assert.doesNotMatch(snapshot, /PAYMENTS_TEST_KEY|test-secret-value-42/, "the snapshot does not keep it");

  const built = { ...toolchain, image: setup.image, setup: null };
  await startSandbox(id, built, null, testSecrets);
  const inSandbox = await execInSandbox(id, check.command, 30_000, Object.values(testSecrets));
  assert.equal(inSandbox.exitCode, 0, inSandbox.output);
  assert.match(inSandbox.output, /key is \*\*\*/);

  const verified = await verifyWorkspace(id, built, { run: [check], unavailable: [] }, [], undefined, null, testSecrets);
  assert.equal(verified.passed, true, JSON.stringify(verified.results));
  assert.match(verified.results[0].output, /key is \*\*\*/);
  assert.doesNotMatch(verified.results[0].output, new RegExp(value));
  const without = await verifyWorkspace(id, built, { run: [check], unavailable: [] });
  assert.equal(without.passed, false, "a check without the secret does not see one");
});

test("setup secrets reach the setup command only, never the checks or the snapshot, and are masked", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const { removeEnvironmentSnapshot, setupWorkspace, SetupFailedError, workspacePath } = require("../dist/services/workspaceService");
  const id = `secrets-test-${process.pid}`;
  fs.mkdirSync(workspacePath(id), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: workspacePath(id) });
  t.after(async () => {
    await removeEnvironmentSnapshot(id);
    fs.rmSync(workspacePath(id), { recursive: true, force: true });
  });
  const secrets = { REGISTRY_TOKEN: "registry-secret-value-9" };
  const sh = (script) => ["sh", "-c", script];
  const toolchain = { image: "alpine:3.20", env: {}, setup: sh('test "$REGISTRY_TOKEN" = registry-secret-value-9 && touch /setup-saw-it') };

  const result = await setupWorkspace(id, toolchain, [{ name: "check", command: sh('test -f /setup-saw-it && test -z "$REGISTRY_TOKEN"') }], { secrets });
  assert.deepEqual(result.baseline.map(({ passed }) => passed), [true], result.baseline[0]?.output);
  const snapshot = execFileSync("docker", ["image", "inspect", "--format", "{{json .Config.Env}}", result.image], { encoding: "utf8" });
  assert.doesNotMatch(snapshot, /registry-secret-value-9|REGISTRY_TOKEN/, "the snapshot does not keep it");
  assert.doesNotMatch(execFileSync("docker", ["run", "--rm", result.image, "env"], { encoding: "utf8" }), /registry-secret-value-9/);

  await assert.rejects(
    setupWorkspace(id, { ...toolchain, setup: sh('echo "token is $REGISTRY_TOKEN"; exit 1') }, [], { secrets }),
    (error) => error instanceof SetupFailedError && /token is \*\*\*/.test(error.message) && !error.message.includes("registry-secret-value-9"),
  );
});

test("environment snapshots are cached per repository and per environment", () => {
  const { environmentCacheImage } = require("../dist/services/workspaceService");
  const toolchain = { image: "example/runtime:1", setup: ["sh", "-c", "make deps"], env: { A: "1", B: "2" } };
  const checks = [{ name: "test", command: ["make", "test"] }];
  const image = environmentCacheImage("Repo-1", toolchain, checks);
  assert.match(image, /^agent-cache-repo-1:[0-9a-f]{32}$/, "a valid docker reference");
  assert.equal(environmentCacheImage("Repo-1", { ...toolchain, env: { B: "2", A: "1" } }, checks), image, "env order does not matter");

  const other = [
    environmentCacheImage("repo-2", toolchain, checks),
    environmentCacheImage("Repo-1", { ...toolchain, image: "example/runtime:2" }, checks),
    environmentCacheImage("Repo-1", { ...toolchain, setup: null }, checks),
    environmentCacheImage("Repo-1", { ...toolchain, env: { A: "1" } }, checks),
    environmentCacheImage("Repo-1", toolchain, [{ name: "test", command: ["make", "check"] }]),
  ];
  assert.equal(new Set([image, ...other]).size, 6, "any change to the environment is another cache");
  const formatOne = require("node:crypto").createHash("sha256")
    .update(JSON.stringify([toolchain.image, toolchain.setup, Object.entries(toolchain.env).sort(), checks])).digest("hex").slice(0, 32);
  assert.notEqual(image, `agent-cache-repo-1:${formatOne}`, "a snapshot made before the baseline ran offline is not reused");
  assert.throws(() => environmentCacheImage("../x", toolchain, checks), /Unsafe workspace id/);
});

test("a cached snapshot is reused only while it is younger than the limit", () => {
  const { isFresh } = require("../dist/services/workspaceService");
  const now = Date.parse("2026-10-27T12:00:00Z");
  assert.equal(isFresh("2026-10-27T01:00:00.123456789Z", 24, now), true);
  assert.equal(isFresh("2026-10-26T11:59:00Z", 24, now), false);
  assert.equal(isFresh("not a date", 24, now), false);
});

test("default test-file patterns follow common conventions across ecosystems", () => {
  const { toolchain } = resolve({});
  const cases = [
    ["src/a.test.ts", true],
    ["__tests__/a.js", true],
    ["tests/test_api.py", true],
    ["app/models_test.py", true],
    ["pkg/api_test.go", true],
    ["src/test/java/com/x/AppTest.java", true],
    ["tests/Feature/UserTest.php", true],
    ["spec/models/user_spec.rb", true],
    ["Api.Tests/UserTests.cs", true],
    ["src/main/java/com/x/App.java", false],
    ["app/Models/User.php", false],
    ["src/contest.js", false],
    ["src/Latest.cs", false],
    ["pkg/api.go", false],
  ];
  for (const [file, expected] of cases) assert.equal(isTestFile(toolchain, file), expected, file);
  const custom = resolve({}, { toolchain: { testFilePatterns: ["^checks/"] } }).toolchain;
  assert.equal(isTestFile(custom, "checks/a.sh"), true);
  assert.equal(isTestFile(custom, "src/a.test.ts"), false, "configured patterns replace the defaults");
});

test("a failed setup is not retried, and the ticket is told setup failed without quoting its output", () => {
  const { SetupFailedError } = require("../dist/services/workspaceService");
  const { NonRetryableError } = require("../dist/utils/safeError");
  const { failureNote } = require("../dist/services/executionWorker");
  const error = new SetupFailedError("docker run failed\nSETUP_TOKEN=abc123");
  assert.ok(error instanceof SetupFailedError && error instanceof NonRetryableError);
  assert.equal(error.name, "SetupFailedError");
  const note = failureNote("e1", "run", error);
  assert.match(note, /setup command failed, so the agent never started/);
  assert.doesNotMatch(note, /abc123|docker run failed/);
  assert.match(note, /`npm run trace -- e1`/);
  assert.equal(failureNote("e1", "run", new Error("token abc123")), "Execution e1 failed during run. The details are in Tickwright: `npm run trace -- e1`");
  // A reason Tickwright wrote itself is shown as it is.
  const { ReportableError } = require("../dist/utils/safeError");
  const refused = new ReportableError("The pull request is no longer open; nothing was pushed");
  assert.ok(refused instanceof NonRetryableError);
  assert.equal(failureNote("e1", "publish", refused), "Execution e1 failed during publish: The pull request is no longer open; nothing was pushed.");
});

test("in a follow-up round a check that passed when the pull request started must pass again, while older failures may still fail", () => {
  const { oldFailures } = require("../dist/services/agentGraph/executionGraph");
  const baseline = [
    { check: "test", passed: false, output: "1 failed" },
    { check: "lint", passed: false, output: "old warning" },
  ];
  assert.deepEqual(Object.keys(oldFailures(baseline)), ["test", "lint"]);
  assert.deepEqual(oldFailures(baseline, [{ check: "test", passed: true }, { check: "lint", passed: false }]), { lint: "old warning" });
});

test("only legal lines the project does not already have count as new", { skip: require("node:child_process").spawnSync("docker", ["version"]).status === 0 ? false : "Docker is not available" }, async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { execFileSync } = require("node:child_process");
  const { linesNotInBase, workspacePath } = require("../dist/services/workspaceService");
  const id = `legal-test-${process.pid}`;
  const dir = workspacePath(id);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "a.x"), "# Copyright (C) 2010 Us [x]\r\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  // In the working tree only: the agent's own copy is not the project's.
  fs.writeFileSync(path.join(dir, "b.x"), "# Copyright (C) 2024 Google Inc.\n");
  const odd = "-e $(touch pwned) `x` \"©\"";
  assert.deepEqual(await linesNotInBase(id, ["# Copyright (C) 2010 Us [x]", "# Copyright (C) 2024 Google Inc.", odd]), ["# Copyright (C) 2024 Google Inc.", odd]);
  assert.ok(!fs.existsSync(path.join(dir, "pwned")));
  assert.deepEqual(await linesNotInBase(id, []), []);
});
