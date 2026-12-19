import { test } from "node:test";
import assert from "node:assert/strict";
import { manualClock } from "../src/clock.mjs";
import { LruMap } from "../src/lru.mjs";
import { TtlCache } from "../src/ttl-cache.mjs";

test("lru evicts the oldest", () => {
  const m = new LruMap(2);
  m.set("a", 1);
  m.set("b", 2);
  assert.deepEqual(m.set("c", 3), ["a", 1]);
  assert.deepEqual(m.keys(), ["b", "c"]);
});

test("entries expire", () => {
  const clock = manualClock();
  const c = new TtlCache({ capacity: 3, ttlMs: 100, now: clock.now });
  c.set("a", 1);
  assert.equal(c.get("a"), 1);
  clock.advance(150);
  assert.equal(c.get("a"), undefined);
});
