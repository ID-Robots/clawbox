import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../src/store.mjs";
import { formatItem, formatList } from "../src/format.mjs";

test("due is kept, and null without one", () => {
  const store = createStore();
  assert.equal(store.add("Pay rent", { due: "2026-03-01" }).due, "2026-03-01");
  assert.equal(store.add("Buy milk").due, null);
  assert.deepEqual(store.list().map((i) => i.due), ["2026-03-01", null]);
});

test("a date that is not real is refused", () => {
  const store = createStore();
  for (const bad of ["2026-13-01", "2026-02-30", "2025-02-29", "tomorrow", ""]) {
    assert.throws(() => store.add("x", { due: bad }), undefined, bad);
  }
  assert.equal(store.list().length, 0);
});

test("overdue: before today, not done, oldest first", () => {
  const store = createStore();
  store.add("later", { due: "2026-03-10" });
  const b = store.add("b", { due: "2026-02-20" });
  store.add("today", { due: "2026-03-02" });
  store.add("a", { due: "2026-01-05" });
  store.add("no date");
  const done = store.add("done", { due: "2026-01-01" });
  store.complete(done.id);
  assert.deepEqual(store.overdue("2026-03-02").map((i) => i.title), ["a", "b"]);
  store.complete(b.id);
  assert.deepEqual(store.overdue("2026-03-02").map((i) => i.title), ["a"]);
});

test("format shows the due date and OVERDUE", () => {
  const item = { id: 3, title: "Pay rent", done: false, due: "2026-03-01" };
  assert.equal(formatItem(item, "2026-03-02"), "[ ] 3. Pay rent (due 2026-03-01) OVERDUE");
  assert.equal(formatItem(item, "2026-03-01"), "[ ] 3. Pay rent (due 2026-03-01)");
  assert.equal(formatItem(item), "[ ] 3. Pay rent (due 2026-03-01)");
  assert.equal(formatItem({ ...item, done: true }, "2026-04-01"), "[x] 3. Pay rent (due 2026-03-01)");
  assert.equal(formatItem({ id: 4, title: "Buy milk", done: false, due: null }, "2026-04-01"), "[ ] 4. Buy milk");
  assert.equal(formatItem({ id: 5, title: "Old record", done: false }, "2026-04-01"), "[ ] 5. Old record");
});

test("formatList passes today on", () => {
  const items = [
    { id: 1, title: "A", done: false, due: "2026-01-01" },
    { id: 2, title: "B", done: false, due: null },
  ];
  assert.equal(formatList(items, "2026-02-01"), "[ ] 1. A (due 2026-01-01) OVERDUE\n[ ] 2. B");
  assert.equal(formatList([], "2026-02-01"), "Nothing to do.");
});
