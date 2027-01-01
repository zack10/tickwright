const assert = require("node:assert/strict");
const test = require("node:test");

process.env.ENCRYPTION_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const { hashSnapshot } = require("../dist/services/executionService");
const {
  openIntegrationConfig,
  redactIntegration,
  sealIntegrationConfig,
} = require("../dist/services/integrationConfigService");

test("integration credentials are encrypted and redacted", () => {
  const sealed = sealIntegrationConfig({ token: "secret", boardId: "board" });
  assert.equal(JSON.stringify(sealed).includes("secret"), false);
  assert.deepEqual(openIntegrationConfig(sealed), {
    token: "secret",
    boardId: "board",
  });
  const redacted = redactIntegration({ id: "1", encryptedConfig: sealed });
  assert.deepEqual(redacted, { id: "1", config: { configured: true } });
});

test("approval snapshot hashes are deterministic and content-bound", () => {
  assert.equal(hashSnapshot({ diff: "a" }), hashSnapshot({ diff: "a" }));
  assert.notEqual(hashSnapshot({ diff: "a" }), hashSnapshot({ diff: "b" }));
});

test("the agent's and the reviewer's API keys are encrypted and redacted", () => {
  const { protectAgentConfig, redactAgent } = require("../dist/utils/agentConfig");
  const { decrypt } = require("../dist/utils/crypto");
  const config = protectAgentConfig({
    apiKey: "agent-key",
    reviewer: { provider: "openai", model: "gpt-5", apiKey: "reviewer-key" },
  });
  assert.equal(/agent-key|reviewer-key/.test(JSON.stringify(config)), false);
  assert.equal(decrypt(config.reviewer.apiKey), "reviewer-key");
  assert.deepEqual(redactAgent({ id: "1", config }).config, { reviewer: { provider: "openai", model: "gpt-5" } });

  const perCall = protectAgentConfig({
    models: { triage: { provider: "openai", model: "gpt-5-nano", apiKey: "triage-key" }, plan: { provider: "openai", model: "gpt-5-nano" } },
  });
  assert.equal(JSON.stringify(perCall).includes("triage-key"), false);
  assert.equal(decrypt(perCall.models.triage.apiKey), "triage-key");
  assert.deepEqual(redactAgent({ id: "1", config: perCall }).config, {
    models: { triage: { provider: "openai", model: "gpt-5-nano" }, plan: { provider: "openai", model: "gpt-5-nano" } },
  });
});

// The API never returns keys, so a client that saved the config it had read erased every key (2026-11-28).
test("an agent update keeps each stored key it does not mention, removes one set to null, and drops one whose provider changed", () => {
  const { keepStoredKeys, protectAgentConfig, redactAgent } = require("../dist/utils/agentConfig");
  const { decrypt } = require("../dist/utils/crypto");
  const stored = protectAgentConfig({
    apiKey: "agent-key",
    reviewer: { provider: "openai", model: "gpt-5", apiKey: "reviewer-key" },
    models: { triage: { provider: "deepseek", model: "deepseek-flash", apiKey: "triage-key" }, plan: { provider: "openai", model: "gpt-5-nano", apiKey: "plan-key" } },
    reasoningEffort: { triage: "low" },
  });
  // What a UI read (no keys), with one setting changed.
  const read = redactAgent({ config: stored }).config;
  const saved = keepStoredKeys(stored, protectAgentConfig({ ...read, reasoningEffort: { triage: "high" } }));
  assert.equal(decrypt(saved.apiKey), "agent-key");
  assert.equal(decrypt(saved.reviewer.apiKey), "reviewer-key");
  assert.equal(decrypt(saved.models.triage.apiKey), "triage-key");
  assert.deepEqual(saved.reasoningEffort, { triage: "high" });

  const replaced = keepStoredKeys(stored, protectAgentConfig({ ...read, apiKey: "new-key" }));
  assert.equal(decrypt(replaced.apiKey), "new-key", "a key sent replaces the stored one");
  assert.equal(JSON.stringify(replaced).includes("new-key"), false, "and is stored encrypted");

  const cleared = keepStoredKeys(stored, protectAgentConfig({ ...read, apiKey: null, models: { ...read.models, plan: { provider: "openai", model: "gpt-5-nano", apiKey: null } } }));
  assert.equal("apiKey" in cleared, false);
  assert.equal("apiKey" in cleared.models.plan, false);
  assert.equal(decrypt(cleared.models.triage.apiKey), "triage-key", "only the key set to null goes");

  const moved = keepStoredKeys(stored, protectAgentConfig({ ...read, models: { ...read.models, triage: { provider: "openai", model: "gpt-5-nano" } } }), true);
  assert.equal("apiKey" in moved, false, "the agent's key stays with its old provider");
  assert.equal("apiKey" in moved.models.triage, false, "so does a call model's");
  assert.equal(decrypt(moved.models.plan.apiKey), "plan-key");
  assert.equal(keepStoredKeys(stored, undefined), undefined, "an update without config leaves it alone");

  // A key per other provider: encrypted, never read back, kept by an update that does not name it, removed by null.
  const many = protectAgentConfig({ keys: { deepseek: "one", gemini: "two" } });
  assert.equal(decrypt(many.keys.deepseek), "one");
  assert.equal("keys" in redactAgent({ config: many }).config, false);
  assert.deepEqual(keepStoredKeys(many, {}).keys, many.keys);
  assert.deepEqual(keepStoredKeys(many, protectAgentConfig({ keys: { gemini: null } })).keys, { deepseek: many.keys.deepseek });
});
