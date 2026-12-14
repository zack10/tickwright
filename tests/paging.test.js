const test = require("node:test");
const assert = require("node:assert");
const { pageOf, ticketPage } = require("../dist/services/paging");

const at = (day) => new Date(`2026-12-${String(day).padStart(2, "0")}T00:00:00Z`);
const run = (workItemId, status, day) => ({ workItemId, status, createdAt: at(day) });

test("a page holds its rows and says where it starts, and a page past the end is the last one", () => {
  assert.deepStrictEqual(pageOf([1, 2, 3], 2, 2), { rows: [3], page: 2, pages: 2, from: 3, to: 3, total: 3 });
  assert.equal(pageOf([1, 2, 3], 9, 2).page, 2);
  assert.equal(pageOf([1, 2, 3], 0, 2).page, 1);
  assert.deepStrictEqual(pageOf([], 1, 10), { rows: [], page: 1, pages: 1, from: 0, to: 0, total: 0 });
});

test("the runs list is one row per ticket, the ticket with the newest run first, however many runs it has", () => {
  const runs = [run("a", "COMPLETED", 1), run("b", "COMPLETED", 2), run("a", "COMPLETED", 5), run("c", "FAILED", 3)];
  const first = ticketPage(runs, { page: 1, size: 2 });
  assert.deepStrictEqual(first.workItemIds, ["a", "c"]);
  assert.equal(first.total, 3);
  assert.deepStrictEqual(ticketPage(runs, { page: 2, size: 2 }).workItemIds, ["b"]);
});

test("a ticket is waiting if any of its runs waits for a person, else running if one still goes, else what its newest run is", () => {
  const runs = [
    run("a", "AWAITING_PUBLISH_APPROVAL", 1),
    run("a", "CANCELED", 4),
    run("b", "RUNNING", 2),
    run("b", "FAILED", 3),
    run("c", "COMPLETED", 1),
    run("c", "BLOCKED", 2),
    run("d", "CANCELED", 1),
    run("e", "SOMETHING_NEW", 1),
    run("f", "COMPLETED", 1),
  ];
  assert.deepStrictEqual(ticketPage(runs, { page: 1, size: 10 }).counts, { all: 6, waiting: 1, running: 2, blocked: 1, done: 1, canceled: 1 });
});

test("a filter pages only its own kind, while the counts still cover every kind", () => {
  const runs = [run("a", "COMPLETED", 3), run("b", "FAILED", 2), run("c", "BLOCKED", 1)];
  const page = ticketPage(runs, { group: "blocked", page: 1, size: 1 });
  assert.deepStrictEqual(page.workItemIds, ["b"]);
  assert.equal(page.total, 2);
  assert.equal(page.counts.all, 3);
});
