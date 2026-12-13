import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDuration, parseDuration } from "../src/duration.mjs";

test("every unit adds up", () => {
  assert.equal(parseDuration("1h1m1s"), 3661);
  assert.equal(parseDuration("2h 5m 10s"), 7510);
  assert.equal(parseDuration("90m"), 5400);
  assert.equal(parseDuration(" 10M "), 600);
});

test("a repeated unit adds up too", () => {
  assert.equal(parseDuration("1m1m"), 120);
});

test("still refuses what is not a duration", () => {
  assert.throws(() => parseDuration("abc"));
  assert.throws(() => parseDuration("5x"));
  assert.throws(() => parseDuration(""));
  assert.throws(() => parseDuration(42));
});

test("round trip", () => {
  for (const s of [1, 59, 61, 3600, 3661, 86399]) assert.equal(parseDuration(formatDuration(s)), s);
});
