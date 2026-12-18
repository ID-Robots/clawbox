import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv, parseLine } from "../src/csv.mjs";

// What the starting parser already got right and a quick regex fix loses:
// empty fields keep their place.
test("empty fields keep their place", () => {
  assert.deepEqual(parseLine("a,,c"), ["a", "", "c"]);
  assert.deepEqual(parseLine("a,b,"), ["a", "b", ""]);
  assert.deepEqual(parseLine(",a"), ["", "a"]);
  assert.deepEqual(parseLine(",,"), ["", "", ""]);
  assert.deepEqual(parseLine(""), [""]);
});

test("spaces are data", () => {
  assert.deepEqual(parseLine(" a , b "), [" a ", " b "]);
});

test("quotes: empty, doubled, and next to empty fields", () => {
  assert.deepEqual(parseLine('"",x'), ["", "x"]);
  assert.deepEqual(parseLine('"say ""hi""",x'), ['say "hi"', "x"]);
  assert.deepEqual(parseLine('a,"b,c",'), ["a", "b,c", ""]);
  assert.deepEqual(parseLine('"a,b",,"c"'), ["a,b", "", "c"]);
});

test("a row with an empty middle column stays aligned", () => {
  const rows = parseCsv('first,middle,last,city\nAda,,"Lovelace, Countess",London\nAlan,M,Turing,\n');
  assert.deepEqual(rows, [
    { first: "Ada", middle: "", last: "Lovelace, Countess", city: "London" },
    { first: "Alan", middle: "M", last: "Turing", city: "" },
  ]);
});
