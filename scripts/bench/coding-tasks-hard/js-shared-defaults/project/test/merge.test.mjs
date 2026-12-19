import { test } from "node:test";
import assert from "node:assert/strict";
import { deepMerge } from "../src/merge.mjs";

test("nested objects merge", () => {
  assert.deepEqual(deepMerge({}, { a: { b: 1, c: 2 } }, { a: { c: 3 } }), { a: { b: 1, c: 3 } });
});

test("arrays replace", () => {
  assert.deepEqual(deepMerge({ list: [1, 2] }, { list: [3] }), { list: [3] });
});
