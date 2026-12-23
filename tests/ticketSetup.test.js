process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const axios = require("axios");
const crypto = require("node:crypto");
const { config } = require("../dist/config");
const prisma = require("../dist/db").default;
const { openIntegrationConfig, sealIntegrationConfig } = require("../dist/services/integrationConfigService");
const { checkTickets, editTickets, removeTickets, retireDuplicates, saveTickets, ticketFields, ticketSetup } = require("../dist/services/ticketSetup");

const repoId = "11111111-1111-4111-8111-111111111111";
const repository = { id: repoId, owner: "Acme", name: "shop", provider: "GITHUB", connectionId: null, githubInstallationId: "7" };
let agents = [];
let connections = [];
const stored = () => ({ ...repository, projectId: "p", project: { id: "p", agents } });
prisma.repository.findFirst = async ({ where }) => (where.id === repoId ? stored() : null);
prisma.repository.findMany = async () => [stored()];
let runs = [];
prisma.execution.findMany = async () => runs;
prisma.integrationConnection.findMany = async ({ where }) => connections.filter((item) => item.enabled && (typeof where.type === "string" ? item.type === where.type : where.type.in.includes(item.type)));
prisma.integrationConnection.upsert = async ({ where, create, update }) => {
  const key = where.projectId_type_name;
  const found = connections.find((item) => item.projectId === key.projectId && item.type === key.type && item.name === key.name);
  if (found) return Object.assign(found, update);
  const row = { id: connections.length ? `c${connections.length}` : "c", enabled: true, lastError: null, ...create };
  connections.push(row);
  return row;
};
prisma.integrationConnection.update = async ({ where, data }) => Object.assign(connections.find((item) => item.id === where.id), data);
prisma.integrationConnection.findFirst = async ({ where }) =>
  connections.find((item) => item.id === where.id && item.enabled === where.enabled && (typeof where.type === "string" ? item.type === where.type : where.type.in.includes(item.type))) ?? null;
const trelloGet = async (url) => {
  if (url.endsWith("/members/me/boards")) return { data: [{ id: "b1", name: "Product" }] };
  if (url.endsWith("/boards/b1")) return { data: { name: "Product" } };
  if (url.endsWith("/members")) return { data: [{ username: "sam", fullName: "Sam Lee" }] };
  if (url.endsWith("/labels")) return { data: [{ name: "agent" }, { name: "" }] };
  if (url.endsWith("/lists")) return { data: [{ id: "l1", name: "Ready" }] };
  return { data: [{ id: "card", name: "T", desc: "", url: "u", idList: "l1", labels: [{ name: "agent" }] }] };
};
axios.get = trelloGet;
const trello = { apiKey: "key-secret", token: "token-secret", boardId: "b1", eligibleLabel: "agent", eligibleLists: ["Ready"] };
const answers = { source: "TRELLO", repositoryId: repoId, values: trello, approvers: "sam, kim", confirmed: "1" };
prisma.integrationConnection.updateMany = async ({ where, data }) => {
  const hit = connections.filter((item) => item.id === where.id && (!where.type || where.type.in.includes(item.type)));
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
  assert.deepStrictEqual(await checkTickets(unconfirmed), { waiting: 1, same: false });
  await assert.rejects(saveTickets({ ...answers, confirmed: "0" }), /check again/);
  assert.equal(connections.length, 0);
});

test("a saved connection shows what was chosen and never returns its secrets", async () => {
  const saved = await saveTickets(answers);
  assert.deepStrictEqual(
    saved.connected[0].details.map((detail) => detail.value),
    ["Product", "agent", "Ready", "sam, kim", "None"],
  );
  assert.equal(saved.connected[0].repositoryId, repoId);
  assert.ok(!/secret/.test(JSON.stringify([saved, connections, await ticketSetup()])));
});

test("a saved source counts its own tracker's tickets for its repository by where each one stands", async () => {
  const run = (status, state, more = {}) => ({ repositoryId: repoId, status, workItem: { externalSystem: "TRELLO" }, events: state ? [{ payload: { state, mergedAsWritten: false } }] : [], artifacts: status === "COMPLETED" ? [{ id: "pr" }] : [], ...more });
  runs = [
    run("COMPLETED", "MERGED"), run("COMPLETED", "MERGED"), run("COMPLETED"), run("COMPLETED", "CLOSED"), run("BLOCKED"), run("AWAITING_PLAN_APPROVAL"),
    run("COMPLETED", "MERGED", { workItem: { externalSystem: "GITHUB_ISSUES" } }), run("COMPLETED", "MERGED", { repositoryId: "another" }),
  ];
  assert.deepStrictEqual((await ticketSetup()).connected[0].counts, { tickets: 6, merged: 2, open: 1, inProgress: 1, notMerged: 2 });
  runs = [];
  assert.equal((await ticketSetup()).connected[0].counts.tickets, 0);
});

test("the same tickets are not picked up twice", async () => {
  connections[0].projectId = "another";
  await assert.rejects(saveTickets(answers), /already picked up/);
  assert.equal(connections.length, 1);
});

test("a typed Trello key offers Connect, which asks Trello to post the token back to the page's own address", async () => {
  const { fields } = await ticketFields({ source: "TRELLO", repositoryId: repoId, values: { apiKey: "k1" } });
  const token = fields.find((field) => field.key === "token");
  assert.match(token.connect.url, /callback_method=postMessage&return_url=\{origin\}$/);
  assert.match(token.connect.url, /key=k1&/);
  assert.match(token.link.url, /response_type=token&key=k1$/, "pasting a token stays possible");
});

test("a saved source opens for a change without its secrets, and a change keeps them and replaces it in place", async () => {
  connections[0].projectId = "p";
  // Made through the API: its name is not its board and label (the e2e setup finds it by this name).
  connections[0].name = "e2e-trello-abc";
  const edit = await editTickets({ id: "c" });
  assert.deepStrictEqual([edit.source, edit.repositoryId, edit.approvers], ["TRELLO", repoId, "sam,kim"]);
  assert.deepStrictEqual(edit.values, { boardId: "b1", eligibleLabel: "agent", eligibleLists: ["Ready"] });
  // Trello's token link carries the key: it must not reach the page either.
  assert.ok(!/key-secret|token-secret/.test(JSON.stringify(edit)), "no key or token, not even inside a link");
  const fields = await ticketFields({ source: "TRELLO", repositoryId: repoId, values: { boardId: "b1" }, replaces: "c" });
  assert.equal(fields.more, false, "the saved key and token still read the board");
  assert.ok(!/key-secret|token-secret/.test(JSON.stringify(fields)));
  // A new key does not work with the old key's token: it asks for a new token, through Connect.
  const rekeyed = await ticketFields({ source: "TRELLO", repositoryId: repoId, values: { apiKey: "new-key" }, replaces: "c" });
  assert.equal(rekeyed.more, true);
  assert.match(rekeyed.fields.find((field) => field.key === "token").connect.url, /key=new-key&/);
  assert.ok(!/token-secret/.test(JSON.stringify(rekeyed)));

  const change = { source: "TRELLO", repositoryId: repoId, values: { boardId: "b1", eligibleLabel: "agent", eligibleLists: ["Ready"] }, approvers: "kim", replaces: "c" };
  assert.deepStrictEqual(await checkTickets(change), { waiting: 1, same: true }, "the source being changed does not count as taking its own tickets");
  await saveTickets({ ...change, confirmed: "1" });
  assert.deepStrictEqual(connections.map((item) => [item.id, item.name, item.enabled]), [["c", "e2e-trello-abc", true]], "same board and label: the same row, its name kept");
  const kept = openIntegrationConfig(connections[0].encryptedConfig);
  assert.deepStrictEqual([kept.apiKey, kept.token, kept.approvers], ["key-secret", "token-secret", ["kim"]]);

  // Another label is another source: it is saved, and the one it replaces stops.
  await saveTickets({ ...change, values: { ...change.values, eligibleLabel: "urgent" }, confirmed: "0" });
  assert.deepStrictEqual(connections.map((item) => [item.name, item.enabled]), [["e2e-trello-abc", false], ["b1 urgent", true]]);
  await assert.rejects(editTickets({ id: "c" }), /No such ticket source/, "a stopped source cannot be changed");
  await assert.rejects(checkTickets({ ...change, replaces: "c1", repositoryId: "22222222-2222-4222-8222-222222222222" }), /repository first|No such ticket source/);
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

test("a repository keeps one enabled connection per board and label: the newest; other labels and repositories are kept", async () => {
  const otherRepo = "22222222-2222-4222-8222-222222222222";
  const make = (id, values) => ({ id, type: "TRELLO", enabled: true, encryptedConfig: sealIntegrationConfig({ ...trello, repositoryId: repoId, ...values }) });
  connections = [make("old", { token: "old-token" }), make("label", { eligibleLabel: "other" }), make("repo", { repositoryId: otherRepo }), make("new", {})];
  prisma.integrationConnection.updateMany = async ({ where, data }) => {
    connections.filter((item) => where.id.in.includes(item.id)).forEach((item) => Object.assign(item, data));
  };
  const findMany = prisma.integrationConnection.findMany;
  prisma.integrationConnection.findMany = async ({ where }) => (await findMany({ where })).filter((item) => item.id !== where.id.not);
  assert.equal(await retireDuplicates(connections[3]), 1);
  assert.deepStrictEqual(connections.map((item) => `${item.id}:${item.enabled}`), ["old:false", "label:true", "repo:true", "new:true"]);
  // Turning the old one back on makes it the one that stays.
  connections[0].enabled = true;
  assert.equal(await retireDuplicates(connections[0]), 1);
  assert.equal(connections[3].enabled, false);
  assert.equal(await retireDuplicates({ ...connections[3] }), 0, "a disabled connection retires nothing");
});

test("a source's task type labels are saved, shown, opened for a change and kept by it; a label given to two types is refused", async () => {
  connections = [];
  agents = [{ id: "a" }];
  axios.get = trelloGet;
  prisma.integrationConnection.findMany = async ({ where }) => connections.filter((item) => item.enabled && (typeof where.type === "string" ? item.type === where.type : where.type.in.includes(item.type)));
  const typed = { ...answers, taskTypes: { feature: " enhancement, Feature ", refactor: "cleanup", upgrade: "" } };
  const saved = await saveTickets(typed);
  assert.deepStrictEqual(openIntegrationConfig(connections[0].encryptedConfig).taskTypes, { feature: ["enhancement", "Feature"], refactor: ["cleanup"] }, "a type with no label is left out");
  assert.equal(saved.connected[0].details.at(-1).value, "enhancement, Feature: feature; cleanup: refactor");
  assert.deepStrictEqual(saved.taskTypes, ["bug fix", "feature", "refactor", "upgrade", "tests or docs"]);

  const edit = await editTickets({ id: connections[0].id });
  assert.deepStrictEqual(edit.taskTypes, { feature: "enhancement,Feature", refactor: "cleanup" });
  await saveTickets({ ...answers, taskTypes: edit.taskTypes, replaces: edit.id });
  assert.deepStrictEqual(openIntegrationConfig(connections[0].encryptedConfig).taskTypes, { feature: ["enhancement", "Feature"], refactor: ["cleanup"] }, "a change that leaves them alone keeps them");

  await assert.rejects(checkTickets({ ...answers, taskTypes: { feature: "Cleanup", refactor: "cleanup" }, replaces: edit.id }), /"cleanup" is given to two task types/);
  await assert.rejects(saveTickets({ ...answers, taskTypes: { feature: "x".repeat(51) }, replaces: edit.id }), /each at most 50 characters/, "a map that could not be read back is not saved");
  assert.deepStrictEqual(openIntegrationConfig(connections[0].encryptedConfig).taskTypes, { feature: ["enhancement", "Feature"], refactor: ["cleanup"] });
});
