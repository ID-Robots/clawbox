import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../src/store.mjs";
import { formatItem } from "../src/format.mjs";

test("overdue", () => {
  const store = createStore();
  store.add("a", { due: "2026-01-01" });
  assert.equal(store.overdue("2026-01-02").length, 1);
  assert.equal(formatItem(store.list()[0], "2026-01-02"), "[ ] 1. a (due 2026-01-01) OVERDUE");
});
