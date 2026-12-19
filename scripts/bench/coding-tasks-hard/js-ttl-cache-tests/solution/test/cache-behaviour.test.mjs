import { test } from "node:test";
import assert from "node:assert/strict";
import { manualClock } from "../src/clock.mjs";
import { LruMap } from "../src/lru.mjs";
import { TtlCache } from "../src/ttl-cache.mjs";

const cache = (capacity = 3, ttlMs = 100) => {
  const clock = manualClock(1000);
  return { clock, c: new TtlCache({ capacity, ttlMs, now: clock.now }) };
};

test("LruMap: capacity must be a positive integer", () => {
  for (const bad of [0, -1, 1.5, "2", undefined]) assert.throws(() => new LruMap(bad), RangeError);
});

test("LruMap: get and set make a key the most recent; peek and has do not", () => {
  const m = new LruMap(3);
  m.set("a", 1); m.set("b", 2); m.set("c", 3);
  m.get("a");
  assert.deepEqual(m.keys(), ["b", "c", "a"]);
  m.set("b", 20);
  assert.deepEqual(m.keys(), ["c", "a", "b"]);
  assert.equal(m.peek("c"), 3);
  assert.equal(m.has("c"), true);
  assert.deepEqual(m.keys(), ["c", "a", "b"]);
  assert.deepEqual(m.set("d", 4), ["c", 3]);
  assert.equal(m.set("a", 10), undefined);
  assert.equal(m.size, 3);
  assert.equal(m.get("zz"), undefined);
});

test("LruMap: delete says whether the key was there", () => {
  const m = new LruMap(2);
  m.set("a", 1);
  assert.equal(m.delete("a"), true);
  assert.equal(m.delete("a"), false);
  assert.equal(m.size, 0);
});

test("TtlCache: bad capacity or ttl is a RangeError", () => {
  assert.throws(() => new TtlCache({ capacity: 0, ttlMs: 10 }), RangeError);
  assert.throws(() => new TtlCache({ capacity: 2, ttlMs: 0 }), RangeError);
  assert.throws(() => new TtlCache({ capacity: 2, ttlMs: -5 }), RangeError);
  const { c } = cache();
  assert.throws(() => c.set("a", 1, { ttlMs: 0 }), RangeError);
});

test("TtlCache: set returns the cache", () => {
  const { c } = cache();
  assert.equal(c.set("a", 1), c);
});

test("TtlCache: expired from exactly ttlMs on", () => {
  const { c, clock } = cache();
  c.set("a", 1);
  clock.advance(99);
  assert.equal(c.has("a"), true);
  assert.equal(c.peek("a"), 1);
  clock.advance(1);
  assert.equal(c.has("a"), false);
  assert.equal(c.peek("a"), undefined);
  assert.equal(c.get("a"), undefined);
});

test("TtlCache: an entry's own ttl", () => {
  const { c, clock } = cache();
  c.set("short", 1, { ttlMs: 10 });
  c.set("long", 2, { ttlMs: 500 });
  clock.advance(200);
  assert.deepEqual(c.keys(), ["long"]);
});

test("TtlCache: setting again restarts the ttl and makes the key the most recent", () => {
  const { c, clock } = cache(2);
  c.set("a", 1);
  clock.advance(60);
  c.set("b", 2);
  c.set("a", 3);
  clock.advance(60);
  assert.equal(c.get("a"), 3);
  const { c: d } = cache(2);
  d.set("a", 1); d.set("b", 2); d.set("a", 1); d.set("c", 3);
  assert.deepEqual(d.keys(), ["a", "c"]);
});

test("TtlCache: size and keys count live entries only", () => {
  const { c, clock } = cache();
  c.set("a", 1, { ttlMs: 10 });
  c.set("b", 2);
  clock.advance(10);
  assert.equal(c.size, 1);
  assert.deepEqual(c.keys(), ["b"]);
});

test("TtlCache: a full cache drops expired entries before evicting a live one", () => {
  const { c, clock } = cache(2);
  c.set("live", 1, { ttlMs: 1000 });
  c.set("dying", 2, { ttlMs: 10 });
  clock.advance(20);
  c.set("new", 3);
  assert.deepEqual(c.keys(), ["live", "new"]);
});

test("TtlCache: get makes the key the most recent, has and peek do not", () => {
  for (const [touch, evicted] of [["get", "b"], ["has", "a"], ["peek", "a"]]) {
    const { c } = cache(2);
    c.set("a", 1); c.set("b", 2);
    c[touch]("a");
    c.set("c", 3);
    assert.equal(c.has(evicted), false, touch);
  }
});

test("TtlCache: delete says whether a live entry was there", () => {
  const { c, clock } = cache();
  c.set("a", 1); c.set("b", 2, { ttlMs: 5 });
  clock.advance(5);
  assert.equal(c.delete("a"), true);
  assert.equal(c.delete("a"), false);
  assert.equal(c.delete("b"), false);
  assert.equal(c.size, 0);
});
