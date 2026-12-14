const test = require("node:test");
const assert = require("node:assert");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const noShell = spawnSync("sh", ["-c", "true"]).status !== 0 && "needs sh";

test("the setup script fills a new env file with secrets and never changes one that exists", { skip: noShell }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-")).replace(/\\/g, "/");
  const env = { ...process.env, ENV_FILE: `${dir}/.env.prod`, AGENT_DATA_DIR: `${dir}/data` };
  const run = () => execFileSync("sh", ["scripts/setup.sh", "--no-start"], { env, encoding: "utf8" });

  const output = run();
  const written = fs.readFileSync(env.ENV_FILE, "utf8");
  const value = (name) => new RegExp(`^${name}=(.*)$`, "m").exec(written)[1];
  for (const name of ["POSTGRES_PASSWORD", "RABBITMQ_PASSWORD"]) assert.match(value(name), /^[0-9a-f]{48}$/);
  for (const name of ["API_AUTH_TOKEN", "ENCRYPTION_KEY"]) assert.match(value(name), /^[0-9a-f]{64}$/);
  assert.equal(value("AGENT_DATA_DIR"), env.AGENT_DATA_DIR);
  assert.ok(!written.includes("\r"));
  assert.ok(!output.includes(value("ENCRYPTION_KEY")), "a secret was printed");

  assert.match(run(), /left as it is/);
  assert.equal(fs.readFileSync(env.ENV_FILE, "utf8"), written);
  fs.rmSync(dir, { recursive: true, force: true });
});
