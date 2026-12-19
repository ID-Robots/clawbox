import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyDoc } from "../src/doc.mjs";
import { canRedo, canUndo, createHistory, reduce } from "../src/history.mjs";
import { createStore } from "../src/store.mjs";

const names = (h) => h.present.items.map((it) => it.name);

test("add, undo, redo", () => {
  let h = createHistory(emptyDoc());
  h = reduce(h, { type: "add", id: 1, name: "milk" });
  h = reduce(h, { type: "add", id: 2, name: "eggs" });
  assert.deepEqual(names(h), ["milk", "eggs"]);
  h = reduce(h, { type: "undo" });
  assert.deepEqual(names(h), ["milk"]);
  assert.ok(canRedo(h));
  h = reduce(h, { type: "redo" });
  assert.deepEqual(names(h), ["milk", "eggs"]);
  assert.ok(canUndo(h));
});

test("the store tells its listeners", () => {
  const store = createStore(emptyDoc());
  const seen = [];
  store.subscribe((doc) => seen.push(doc.items.length));
  store.dispatch({ type: "add", id: 1, name: "milk" });
  assert.deepEqual(seen, [1]);
  assert.equal(store.getState().items[0].name, "milk");
});
