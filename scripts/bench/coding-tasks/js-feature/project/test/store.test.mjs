import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../src/store.mjs";

test("add and list", () => {
  const store = createStore();
  store.add("Buy milk");
  store.add("  Call the bank ");
  assert.deepEqual(store.list().map((i) => i.title), ["Buy milk", "Call the bank"]);
});

test("complete", () => {
  const store = createStore();
  const item = store.add("Buy milk");
  store.complete(item.id);
  assert.equal(store.list()[0].done, true);
  assert.throws(() => store.complete(99));
});

test("an empty title is refused", () => {
  assert.throws(() => createStore().add("   "));
});
