import { test } from "node:test";
import assert from "node:assert/strict";
import { formatItem, formatList } from "../src/format.mjs";

test("formatItem", () => {
  assert.equal(formatItem({ id: 1, title: "Buy milk", done: false }), "[ ] 1. Buy milk");
  assert.equal(formatItem({ id: 2, title: "Call the bank", done: true }), "[x] 2. Call the bank");
});

test("formatList", () => {
  assert.equal(formatList([]), "Nothing to do.");
  assert.equal(formatList([{ id: 1, title: "A", done: false }, { id: 2, title: "B", done: true }]), "[ ] 1. A\n[x] 2. B");
});
