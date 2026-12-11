const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

// config is read once at load, so each case loads it in a fresh process.
const gitBuildWith = (env) =>
  execFileSync(process.execPath, ["-e", `process.stdout.write(require(${JSON.stringify(path.join(__dirname, "..", "dist", "config"))}).config.gitBuild)`], {
    env: { PATH: process.env.PATH, ...env },
  }).toString();

test("the build shown by /health is the one the image was built with", () => {
  assert.equal(gitBuildWith({ GIT_BUILD: "v0.2.0-171-g10597ee" }), "v0.2.0-171-g10597ee");
});

test("a build nobody named is reported as unknown, never as a made-up value", () => {
  assert.equal(gitBuildWith({}), "unknown");
});
