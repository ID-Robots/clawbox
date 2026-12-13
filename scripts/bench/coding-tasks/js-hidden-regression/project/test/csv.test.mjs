import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv, parseLine } from "../src/csv.mjs";

test("plain fields", () => {
  assert.deepEqual(parseLine("Ada,Lovelace,London"), ["Ada", "Lovelace", "London"]);
});

test("a quoted field may hold a comma", () => {
  assert.deepEqual(parseLine('Ada,"Lovelace, Countess",London'), ["Ada", "Lovelace, Countess", "London"]);
});

test("rows keyed by the header", () => {
  assert.deepEqual(parseCsv("first,last\nAda,Lovelace\n"), [{ first: "Ada", last: "Lovelace" }]);
});
