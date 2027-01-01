process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const axios = require("axios");
const { config } = require("../dist/config");
const prisma = require("../dist/db").default;
const { appCredentials } = require("../dist/integrations/githubApp");
const { connectRepository, saveGithubApp } = require("../dist/services/githubSetup");

const pem = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
let stored = null;
const connected = [];
prisma.hostApp.findUnique = async () => stored;
prisma.hostApp.create = async ({ data }) => (stored = data);
prisma.repository.findMany = async () => connected;
prisma.repository.create = async ({ data }) => connected.push(data);
prisma.project.findFirst = async ({ where }) => (where.isSetup ? { id: "p" } : where.id === "q" ? { id: "q" } : null);
prisma.integrationConnection.upsert = async ({ create }) => ({ id: `connection of ${create.projectId}` });
axios.get = async (url) => {
  if (url.endsWith("/app")) return { data: { name: "Tickwright x", html_url: "https://github.com/apps/x" } };
  if (url.endsWith("/app/installations")) return { data: [{ id: 7 }] };
  return { data: { repositories: [{ name: "shop", default_branch: "trunk", owner: { login: "acme" } }] } };
};
axios.post = async (url) => (url.includes("/conversions") ? { data: { id: 42, pem } } : { data: { token: "t" } });

test("the app from a manifest code is stored encrypted, never returned, and never replaced", async () => {
  config.githubAppId = "";
  config.githubAppPrivateKey = "";
  const saved = await saveGithubApp({ code: "abc" });
  assert.equal(saved.app.source, "page");
  assert.ok(!JSON.stringify(saved).includes("PRIVATE KEY"));
  assert.ok(!JSON.stringify(stored).includes("PRIVATE KEY"));
  assert.deepStrictEqual(await appCredentials(), { appId: "42", privateKey: pem, source: "page" });
  await assert.rejects(saveGithubApp({ appId: "1", privateKey: pem }), /already connected/);
});

test("an app set in the environment wins over the stored one", async () => {
  config.githubAppId = "9";
  config.githubAppPrivateKey = "env\\nkey";
  assert.deepStrictEqual(await appCredentials(), { appId: "9", privateKey: "env\nkey", source: "env" });
  config.githubAppId = "";
});

test("only a repository GitHub lists for the app can be connected, with its own default branch", async () => {
  await assert.rejects(connectRepository({ installationId: "7", owner: "acme", name: "other" }), /no access/);
  const after = await connectRepository({ installationId: "7", owner: "acme", name: "shop" });
  assert.equal(connected[0].defaultBranch, "trunk");
  assert.equal(after.repositories[0].connected, true);
});

test("a repository goes into the chosen project with that project's own connection, and into no other when it is gone", async () => {
  assert.equal(connected[0].projectId, "p");
  connected.length = 0;
  const shop = { installationId: "7", owner: "acme", name: "shop" };
  await assert.rejects(connectRepository({ ...shop, projectId: "gone" }), /Project not found/);
  assert.equal(connected.length, 0);
  await connectRepository({ ...shop, projectId: "q" });
  assert.deepStrictEqual([connected[0].projectId, connected[0].connectionId], ["q", "connection of q"]);
});
