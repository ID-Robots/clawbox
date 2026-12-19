import { test } from "node:test";
import assert from "node:assert/strict";
import { manualClock } from "../src/clock.mjs";
import { LruMap } from "../src/lru.mjs";
import { TtlCache } from "../src/ttl-cache.mjs";

const make = (capacity, ttlMs = 100) => {
  const clock = manualClock(50);
  return { clock, c: new TtlCache({ capacity, ttlMs, now: clock.now }) };
};

test("a key set again is the most recent (LruMap)", () => {
  const m = new LruMap(2);
  m.set("a", 1); m.set("b", 2);
  assert.equal(m.set("a", 9), undefined);
  assert.deepEqual(m.set("c", 3), ["b", 2]);
  assert.deepEqual(m.keys(), ["a", "c"]);
  assert.equal(m.peek("a"), 9);
});

test("a key set again is the most recent (TtlCache)", () => {
  const { c } = make(2);
  c.set("a", 1).set("b", 2).set("a", 3).set("c", 4);
  assert.deepEqual(c.keys(), ["a", "c"]);
  assert.equal(c.get("a"), 3);
});

test("size counts live entries", () => {
  const { c, clock } = make(5);
  c.set("a", 1, { ttlMs: 10 }).set("b", 2, { ttlMs: 20 }).set("c", 3);
  clock.advance(10);
  assert.equal(c.size, 2);
  clock.advance(10);
  assert.equal(c.size, 1);
  clock.advance(80);
  assert.equal(c.size, 0);
});

test("a full cache drops expired entries first", () => {
  const { c, clock } = make(3);
  c.set("old", 1, { ttlMs: 1000 }).set("x", 2, { ttlMs: 10 }).set("y", 3, { ttlMs: 10 });
  clock.advance(10);
  c.set("n1", 4).set("n2", 5);
  assert.deepEqual(c.keys(), ["old", "n1", "n2"]);
  c.set("n3", 6);
  assert.deepEqual(c.keys(), ["n1", "n2", "n3"]);
});

test("replacing a key in a full cache evicts nothing", () => {
  const { c } = make(2);
  c.set("a", 1).set("b", 2).set("b", 3);
  assert.deepEqual(c.keys(), ["a", "b"]);
});

test("documented behaviour stays", () => {
  const { c, clock } = make(2);
  c.set("a", 1);
  clock.advance(99);
  assert.equal(c.peek("a"), 1);
  clock.advance(1);
  assert.equal(c.has("a"), false);
  assert.equal(c.delete("a"), false);
  c.set("p", 1).set("q", 2);
  c.has("p"); c.peek("p");
  c.set("r", 3);
  assert.deepEqual(c.keys(), ["q", "r"]);
  c.get("q");
  c.set("s", 4);
  assert.deepEqual(c.keys(), ["q", "s"]);
  assert.throws(() => new TtlCache({ capacity: 1, ttlMs: 0 }), RangeError);
  assert.throws(() => new TtlCache({ capacity: 0, ttlMs: 1 }), RangeError);
});
