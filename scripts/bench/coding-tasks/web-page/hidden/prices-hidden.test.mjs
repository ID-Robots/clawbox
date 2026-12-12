import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPrice } from "../prices.js";

test("monthly stays as it was, and is the default", () => {
  assert.equal(formatPrice("pro"), "$19 / month");
  assert.equal(formatPrice("pro", "monthly"), "$19 / month");
  assert.equal(formatPrice("team", "monthly"), "$49 / month");
  assert.equal(formatPrice("free"), "Free");
});

test("yearly is ten months", () => {
  assert.equal(formatPrice("pro", "yearly"), "$190 / year");
  assert.equal(formatPrice("team", "yearly"), "$490 / year");
});

test("free is free either way", () => {
  assert.equal(formatPrice("free", "yearly"), "Free");
  assert.equal(formatPrice("free", "monthly"), "Free");
});

test("unknown plans and periods are errors", () => {
  assert.throws(() => formatPrice("gold", "monthly"));
  assert.throws(() => formatPrice("pro", "weekly"));
});
