import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyDoc } from "../src/doc.mjs";
import { canRedo, canUndo, createHistory, reduce } from "../src/history.mjs";
import { createStore } from "../src/store.mjs";

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); }
  return o;
}
/** reduce, with everything it is given frozen: a modification throws. */
const r = (h, a) => reduce(deepFreeze(h), a);
const run = (h, ...actions) => actions.reduce(r, h);
const names = (h) => h.present.items.map((it) => it.name).join(",");
const add = (id, name) => ({ type: "add", id, name });
const ren = (id, name, time) => ({ type: "rename", id, name, ...(time === undefined ? {} : { time }) });
const UNDO = { type: "undo" }, REDO = { type: "redo" };
const undoSteps = (h) => { let n = 0; while (canUndo(h)) { h = reduce(h, UNDO); n++; } return n; };
const start = (...items) => run(createHistory(emptyDoc()), ...items.map((n, i) => add(i + 1, n)));

test("a new step drops the redo steps", () => {
  let h = start("a", "b", "c");
  h = run(h, UNDO, UNDO, add(9, "x"));
  assert.equal(names(h), "a,x");
  assert.equal(canRedo(h), false);
  assert.equal(r(h, REDO), h);
  assert.equal(names(run(h, UNDO, UNDO)), "");
});

test("no-op actions return the same history and keep redo", () => {
  let h = run(start("a", "b"), UNDO);
  assert.equal(r(h, ren(1, "a", 0)), h);
  assert.equal(r(h, { type: "move", id: 1, to: 0 }), h);
  assert.equal(r(h, { type: "batch", actions: [] }), h);
  assert.equal(r(h, { type: "batch", actions: [ren(1, "a")] }), h);
  assert.ok(canRedo(h));
  assert.equal(names(r(h, REDO)), "a,b");
});

test("undo and redo with nothing to do return the same history", () => {
  const h = createHistory(emptyDoc());
  assert.equal(r(h, UNDO), h);
  assert.equal(r(h, REDO), h);
  const one = run(h, add(1, "a"));
  assert.equal(r(one, REDO), one);
});

test("renames of one item within 1000 ms are one step, sliding", () => {
  let h = start("a");
  h = run(h, ren(1, "ab", 0), ren(1, "abc", 900), ren(1, "abcd", 1800), ren(1, "abcde", 2800));
  assert.equal(names(h), "abcde");
  assert.equal(names(r(h, UNDO)), "a");
  assert.equal(undoSteps(h), 2);
});

test("1000 ms merges, 1001 ms does not", () => {
  const h = run(start("a"), ren(1, "b", 5000), ren(1, "c", 6000), ren(1, "d", 7001));
  assert.equal(names(r(h, UNDO)), "c");
  assert.equal(names(run(h, UNDO, UNDO)), "a");
});

test("a rename of another item, or after another kind of step, starts a new step", () => {
  let h = run(start("a", "b"), ren(1, "a1", 0), ren(2, "b1", 10), ren(1, "a2", 20));
  assert.equal(undoSteps(h), 5);
  h = run(start("a"), ren(1, "a1", 0), add(2, "z"), ren(1, "a2", 10));
  assert.equal(names(r(h, UNDO)), "a1,z");
});

test("undo and redo end a typing run", () => {
  let h = run(start("a"), ren(1, "b", 0), ren(1, "c", 100), UNDO, REDO, ren(1, "d", 200));
  assert.equal(names(r(h, UNDO)), "c");
  h = run(start("a", "b"), ren(1, "x", 0), add(3, "q"), UNDO, ren(1, "y", 100));
  assert.equal(names(r(h, UNDO)), "x,b");
});

test("a run that ends where it started is still one step; renames without time never merge", () => {
  const h = run(start("a"), ren(1, "ab", 0), ren(1, "a", 100));
  assert.equal(names(h), "a");
  assert.ok(canUndo(h));
  assert.equal(undoSteps(h), 2);
  const t = run(start("a"), ren(1, "b"), ren(1, "c"));
  assert.equal(names(r(t, UNDO)), "b");
});

test("a batch is one step; renames do not merge into or out of it", () => {
  let h = start("a", "b");
  h = run(h, ren(1, "a1", 0), { type: "batch", actions: [ren(1, "a2", 10), add(3, "c"), { type: "move", id: 3, to: 0 }] }, ren(1, "a3", 20));
  assert.equal(names(h), "c,a3,b");
  assert.equal(names(r(h, UNDO)), "c,a2,b");
  assert.equal(names(run(h, UNDO, UNDO)), "a1,b");
  assert.equal(names(run(h, UNDO, UNDO, UNDO)), "a,b");
});

test("a failing batch throws and changes nothing", () => {
  const h = run(start("a"), UNDO);
  assert.throws(() => r(h, { type: "batch", actions: [add(2, "b"), ren(99, "x")] }));
  assert.equal(names(h), "");
  assert.ok(canRedo(h));
  for (const bad of [UNDO, REDO, { type: "batch", actions: [] }]) {
    assert.throws(() => r(h, { type: "batch", actions: [add(5, "e"), bad] }), TypeError);
  }
});

test("only `limit` steps are kept, the oldest forgotten", () => {
  let h = createHistory(emptyDoc(), { limit: 3 });
  for (let i = 1; i <= 6; i++) h = r(h, add(i, `n${i}`));
  assert.equal(undoSteps(h), 3);
  assert.equal(names(run(h, UNDO, UNDO, UNDO)), "n1,n2,n3");
  assert.equal(names(run(h, UNDO, UNDO, UNDO, REDO, REDO, REDO)), "n1,n2,n3,n4,n5,n6");
  const t = run(createHistory(emptyDoc(), { limit: 2 }), add(1, "a"), ren(1, "b", 0), ren(1, "c", 10), ren(1, "d", 20));
  assert.equal(names(run(t, UNDO, UNDO)), "");
});

test("limit 0: actions apply, nothing to undo", () => {
  const h = run(createHistory(emptyDoc(), { limit: 0 }), add(1, "a"), add(2, "b"));
  assert.equal(names(h), "a,b");
  assert.equal(canUndo(h), false);
  assert.equal(r(h, UNDO), h);
});

test("the default limit is 100", () => {
  let h = createHistory(emptyDoc());
  for (let i = 1; i <= 120; i++) h = reduce(h, add(i, String(i)));
  assert.equal(undoSteps(h), 100);
});

test("unknown actions are a TypeError; the inputs are never modified", () => {
  const h = start("a");
  assert.throws(() => r(h, { type: "paint" }), TypeError);
  const doc = deepFreeze({ items: [{ id: 1, name: "a" }, { id: 2, name: "b" }] });
  const out = run(createHistory(doc), { type: "move", id: 1, to: 1 }, ren(2, "c", 0), { type: "remove", id: 1 }, UNDO, UNDO, REDO);
  assert.equal(names(out), "c,a");
  assert.deepEqual(doc.items.map((i) => i.name), ["a", "b"]);
});

test("the store calls no one when nothing changed", () => {
  const store = createStore(emptyDoc());
  const seen = [];
  store.subscribe((doc) => seen.push(doc.items.map((i) => i.name).join(",")));
  store.dispatch(add(1, "a"));
  store.dispatch(ren(1, "a"));
  store.dispatch({ type: "move", id: 1, to: 0 });
  store.dispatch(REDO);
  store.dispatch(UNDO);
  store.dispatch(UNDO);
  store.dispatch(REDO);
  assert.deepEqual(seen, ["a", "", "a"]);
});

test("listeners of the moment, in order, each once", () => {
  const store = createStore(emptyDoc());
  const calls = [];
  let offB = null, offC = null;
  const offA = store.subscribe(() => { calls.push("A"); offA(); offA(); });
  offB = store.subscribe(() => { calls.push("B"); offC(); store.subscribe(() => calls.push("late")); });
  offC = store.subscribe(() => calls.push("C"));
  store.subscribe(() => calls.push("D"));
  store.dispatch(add(1, "a"));
  assert.deepEqual(calls, ["A", "B", "C", "D"]);
  calls.length = 0;
  offB();
  store.dispatch(add(2, "b"));
  assert.deepEqual(calls, ["D", "late"]);
});

test("the same function subscribed twice is called twice; each unsubscribe removes one", () => {
  const store = createStore(emptyDoc());
  let n = 0;
  const fn = () => { n++; };
  const off1 = store.subscribe(fn);
  store.subscribe(fn);
  store.dispatch(add(1, "a"));
  assert.equal(n, 2);
  off1();
  off1();
  store.dispatch(add(2, "b"));
  assert.equal(n, 3);
});
