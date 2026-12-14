const test = require("node:test");
const assert = require("node:assert");
const { keeper } = require("../dist/utils/keep");

test("an answer is reused until its time is up, and computed again after", async () => {
  const cache = keeper(1000);
  let computed = 0;
  const ask = (now) => cache.get("a", async () => ++computed, now);
  assert.equal(await ask(0), 1);
  assert.equal(await ask(999), 1);
  assert.equal(await ask(1000), 2);
});

test("each key has its own answer, a failure is not kept, and clearing forgets everything", async () => {
  const cache = keeper(1000);
  assert.equal(await cache.get("a", async () => "a", 0), "a");
  assert.equal(await cache.get("b", async () => "b", 0), "b");
  await assert.rejects(cache.get("c", async () => Promise.reject(new Error("no")), 0));
  assert.equal(await cache.get("c", async () => "c", 0), "c");
  cache.clear();
  assert.equal(await cache.get("a", async () => "again", 0), "again");
});
