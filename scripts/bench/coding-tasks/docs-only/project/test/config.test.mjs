import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, loadConfig } from "../src/config.mjs";

test("defaults", () => {
  assert.deepEqual(loadConfig({}), { ...DEFAULTS });
});

test("from the environment", () => {
  const c = loadConfig({ NOTES_PORT: "9000", NOTES_ALLOW_SIGNUP: "1", NOTES_LOG_LEVEL: "debug" });
  assert.equal(c.port, 9000);
  assert.equal(c.allowSignup, true);
  assert.equal(c.logLevel, "debug");
});

test("bad values are refused", () => {
  assert.throws(() => loadConfig({ NOTES_PORT: "eighty" }));
  assert.throws(() => loadConfig({ NOTES_LOG_LEVEL: "loud" }));
});
