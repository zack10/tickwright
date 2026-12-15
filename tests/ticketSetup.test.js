process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const axios = require("axios");
const crypto = require("node:crypto");
const { config } = require("../dist/config");
const prisma = require("../dist/db").default;
const { openIntegrationConfig } = require("../dist/services/integrationConfigService");
const { checkTickets, removeTickets, saveTickets, ticketFields, ticketSetup } = require("../dist/services/ticketSetup");

const repoId = "11111111-1111-4111-8111-111111111111";
const repository = { id: repoId, owner: "Acme", name: "shop", provider: "GITHUB", connectionId: null, githubInstallationId: "7" };
let agents = [];
let connections = [];
const stored = () => ({ ...repository, projectId: "p", project: { id: "p", agents } });
prisma.repository.findFirst = async ({ where }) => (where.id === repoId ? stored() : null);
prisma.repository.findMany = async () => [stored()];
prisma.integrationConnection.findMany = async ({ where }) => connections.filter((item) => item.enabled && (typeof where.type === "string" ? item.type === where.type : where.type.in.includes(item.type)));
prisma.integrationConnection.upsert = async ({ create }) => connections.push({ id: "c", enabled: true, lastError: null, ...create });
axios.get = async (url) => {
  if (url.endsWith("/members/me/boards")) return { data: [{ id: "b1", name: "Product" }] };
  if (url.endsWith("/boards/b1")) return { data: { name: "Product" } };
  if (url.endsWith("/members")) return { data: [{ username: "sam", fullName: "Sam Lee" }] };
  if (url.endsWith("/labels")) return { data: [{ name: "agent" }, { name: "" }] };
  if (url.endsWith("/lists")) return { data: [{ id: "l1", name: "Ready" }] };
  return { data: [{ id: "card", name: "T", desc: "", url: "u", idList: "l1", labels: [{ name: "agent" }] }] };
};
const trello = { apiKey: "key-secret", token: "token-secret", boardId: "b1", eligibleLabel: "agent", eligibleLists: ["Ready"] };
const answers = { source: "TRELLO", repositoryId: repoId, values: trello, approvers: "sam, kim", confirmed: "1" };
prisma.integrationConnection.updateMany = async ({ where, data }) => {
  const hit = connections.filter((item) => item.id === where.id && where.type.in.includes(item.type));
  hit.forEach((item) => Object.assign(item, data));
  return { count: hit.length };
};

test("Trello asks for the key and token, then the board, then its labels and lists", async () => {
  const keys = async (values) => {
    const { fields, more } = await ticketFields({ source: "TRELLO", repositoryId: repoId, values });
    return [fields.map((field) => field.key).join(), more];
  };
  assert.deepStrictEqual(await keys({}), ["apiKey,token", true]);
  assert.deepStrictEqual(await keys({ apiKey: "k", token: "t" }), ["apiKey,token,boardId", true]);
  assert.deepStrictEqual(await keys(trello), ["apiKey,token,boardId,eligibleLabel,eligibleLists", false]);
  const { people } = await ticketFields({ source: "TRELLO", repositoryId: repoId, values: trello });
  assert.deepStrictEqual(people, [{ value: "sam", label: "Sam Lee" }]);
});

test("tickets are refused while the repository's project has no model", async () => {
  await assert.rejects(saveTickets(answers), /Add a model first/);
  assert.equal(connections.length, 0);
});

test("tickets are counted without saving, and saved only for the count that was confirmed", async () => {
  agents = [{ id: "a" }];
  const { confirmed: _, ...unconfirmed } = answers;
  assert.deepStrictEqual(await checkTickets(unconfirmed), { waiting: 1 });
  await assert.rejects(saveTickets({ ...answers, confirmed: "0" }), /check again/);
  assert.equal(connections.length, 0);
});

test("a saved connection shows what was chosen and never returns its secrets", async () => {
  const saved = await saveTickets(answers);
  assert.deepStrictEqual(
    saved.connected[0].details.map((detail) => detail.value),
    ["Product", "agent", "Ready", "sam, kim"],
  );
  assert.equal(saved.connected[0].repositoryId, repoId);
  assert.ok(!/secret/.test(JSON.stringify([saved, connections, await ticketSetup()])));
});

test("the same tickets are not picked up twice", async () => {
  connections[0].projectId = "another";
  await assert.rejects(saveTickets(answers), /already picked up/);
  assert.equal(connections.length, 1);
});

test("GitHub Issues takes its installation and repository from the server, not the page", async () => {
  connections = [];
  config.githubAppId = "1";
  config.githubAppPrivateKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
  axios.post = async () => ({ data: { token: "t" } });
  axios.get = async () => ({ data: [] });
  await saveTickets({ source: "GITHUB_ISSUES", repositoryId: repoId, values: { eligibleLabel: "agent", installationId: "999", owner: "evil" }, approvers: "", confirmed: "0" });
  assert.equal(connections[0].name, "acme/shop agent");
  const stored = openIntegrationConfig(connections[0].encryptedConfig);
  assert.deepStrictEqual([stored.installationId, stored.owner, stored.repo, stored.repositoryId], ["7", "Acme", "shop", repoId]);
});

test("GitHub Issues offers the repository's labels and collaborators, and typed answers when GitHub will not list them", async () => {
  axios.get = async (url) => {
    if (url.endsWith("/repos/Acme/shop/labels")) return { data: [{ name: "agent" }, { name: "a,b" }] };
    assert.match(url, /\/repos\/Acme\/shop\/collaborators$/);
    return { data: [{ login: "sam" }, { login: "kim" }] };
  };
  const { fields, people } = await ticketFields({ source: "GITHUB_ISSUES", repositoryId: repoId, values: {} });
  assert.deepStrictEqual([fields[0].kind, fields[0].options], ["select", [{ value: "agent", label: "agent" }]], "a label with a comma cannot be filtered on");
  assert.deepStrictEqual(people, [{ value: "sam", label: "sam" }, { value: "kim", label: "kim" }]);
  axios.get = async () => {
    throw Object.assign(new Error("Resource not accessible by integration"), { response: { status: 403 } });
  };
  const refused = await ticketFields({ source: "GITHUB_ISSUES", repositoryId: repoId, values: {} });
  assert.equal(refused.people, undefined);
  assert.deepStrictEqual([refused.fields[0].key, refused.fields[0].kind], ["eligibleLabel", "text"]);
});

test("removing a source disables it, and only a ticket source can be removed", async () => {
  await assert.rejects(removeTickets({ id: "no-such-id" }), /No such ticket source/);
  await removeTickets({ id: "c" });
  assert.equal(connections[0].enabled, false);
});
