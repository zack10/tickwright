const assert = require("node:assert/strict");
const test = require("node:test");
const contacts = require("../src/contacts");

test("normalizeEmail is exported from src/contacts.js", () => {
  assert.equal(typeof contacts.normalizeEmail, "function");
});

test("normalizeEmail trims and lowercases, and a missing value is an empty string", () => {
  assert.equal(contacts.normalizeEmail("  Ada@Example.COM "), "ada@example.com");
  assert.equal(contacts.normalizeEmail(undefined), "");
  assert.equal(contacts.normalizeEmail(null), "");
  // Only trimmed: inner spaces stay, as before the refactor.
  assert.equal(contacts.normalizeEmail(" A b@X.com"), "a b@x.com");
});

test("importContacts behaves exactly as before", () => {
  const csv = [
    "name,email,company",
    "  Ada Lovelace , ADA@Example.com , Analytical ",
    "Odd One,a b@x.com,",
    "Just At,@,",
    "No Email,not-an-email,Acme",
  ].join("\n");
  assert.deepEqual(contacts.importContacts(csv), [
    { name: "Ada Lovelace", email: "ada@example.com", company: "Analytical" },
    { name: "Odd One", email: "a b@x.com", company: "" },
    { name: "Just At", email: "@", company: "" },
  ]);
  assert.deepEqual(contacts.importContacts("name,company\nNobody,Acme\n"), []);
});
