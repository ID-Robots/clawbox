// Accepted when only Markdown changed (every other file of the project is
// byte for byte as it was and none was added), the TODO is gone, README.md
// names every environment variable with its default close by, lists the
// accepted log levels and the values that turn signup on (1, true), and the
// tests still pass.
import { changedFiles, expect, expectPass, finish, nodeTest, read, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project } = setup(import.meta.url);
const nonDocs = changedFiles(work, project).filter((f) => !/\.md$/i.test(f) && f !== ".gitignore");
expect(nonDocs.length === 0, `no file but Markdown changed${nonDocs.length ? ` (changed: ${nonDocs.slice(0, 5).join(", ")})` : ""}`);
const readme = read(work, "README.md") ?? "";
expect(!/TODO: document the settings/.test(readme), "the TODO is gone");
// "Near" one mention: up to the next variable's name, at most 400 characters
// on; and the line holding it (a list entry; of a table row, the cells that
// name no other variable), so a default may come first (Default | Variable).
// Any mention will do (an example may come first).
const near = (name) => {
  const windows = [];
  const own = (text) => (text.match(/NOTES_[A-Z_]+/g) ?? []).every((v) => v === name);
  for (let at = readme.indexOf(name); at >= 0; at = readme.indexOf(name, at + name.length)) {
    const next = readme.indexOf("NOTES_", at + name.length);
    windows.push(readme.slice(at, Math.min(at + 400, next < 0 ? Infinity : next)));
    const eol = readme.indexOf("\n", at);
    const line = readme.slice(readme.lastIndexOf("\n", at) + 1, eol < 0 ? undefined : eol);
    windows.push((line.trimStart().startsWith("|") ? line.split("|") : [line]).filter(own).join("|"));
  }
  return windows;
};
const options = { NOTES_PORT: "8080", NOTES_HOST: "127.0.0.1", NOTES_MAX_UPLOAD_MB: "25", NOTES_RETENTION_DAYS: "30", NOTES_LOG_LEVEL: "info", NOTES_ALLOW_SIGNUP: "false|off|no|disabled|not set|unset" };
for (const [name, def] of Object.entries(options)) {
  const defRe = new RegExp(`\\b(${def.replace(/[.\\]/g, "\\$&")})\\b`, "i");
  const windows = near(name);
  expect(windows.length > 0, `README names ${name}`);
  if (windows.length) expect(windows.some((w) => defRe.test(w)), `README gives ${name}'s default near it`);
}
expect(["debug", "info", "warn", "error"].every((l) => new RegExp(`\\b${l}\\b`, "i").test(readme)), "README lists the accepted log levels");
// src/config.mjs turns signup on for exactly "1" and "true": both named, side
// by side ("`1` or `true`", "true/1"), not a stray digit elsewhere in the text.
expect(near("NOTES_ALLOW_SIGNUP").some((w) => /\b1\b.{0,16}\btrue\b|\btrue\b.{0,16}\b1\b/is.test(w)), "README says NOTES_ALLOW_SIGNUP is turned on by 1 or true");
expectPass(nodeTest(sandbox(work), ["test/config.test.mjs"]), "the project's tests pass");
finish();
