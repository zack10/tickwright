const test = require("node:test");
const assert = require("node:assert");
const { config } = require("../dist/config");
const prisma = require("../dist/db").default;
const { setupStatus } = require("../dist/services/setupStatus");

test("a setup step is done only when what it needs is stored, and GitHub also needs the app's key", async () => {
  const has = (agents, repositories, trackers) => {
    prisma.agent.count = async () => agents;
    prisma.repository.count = async () => repositories;
    prisma.integrationConnection.count = async () => trackers;
  };
  prisma.hostApp.findUnique = async () => null;
  config.githubAppId = "1";
  config.githubAppPrivateKey = "key";
  has(0, 0, 0);
  assert.deepStrictEqual(await setupStatus(), { model: false, github: false, tickets: false });
  has(1, 1, 1);
  assert.deepStrictEqual(await setupStatus(), { model: true, github: true, tickets: true });
  config.githubAppPrivateKey = "";
  assert.equal((await setupStatus()).github, false);
});
