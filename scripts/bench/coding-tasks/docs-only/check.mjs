// Accepted when only Markdown changed (every other file of the project is
// byte for byte as it was and none was added), the TODO is gone, README.md
// names every environment variable with its default close by, lists the
// accepted log levels, and the tests still pass.
import { changedFiles, expect, expectPass, finish, nodeTest, read, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, project } = setup(import.meta.url);
const nonDocs = changedFiles(work, project).filter((f) => !/\.md$/i.test(f) && f !== ".gitignore");
expect(nonDocs.length === 0, `no file but Markdown changed${nonDocs.length ? ` (changed: ${nonDocs.slice(0, 5).join(", ")})` : ""}`);
const readme = read(work, "README.md") ?? "";
expect(!/TODO: document the settings/.test(readme), "the TODO is gone");
const options = { NOTES_PORT: "8080", NOTES_HOST: "127.0.0.1", NOTES_MAX_UPLOAD_MB: "25", NOTES_RETENTION_DAYS: "30", NOTES_LOG_LEVEL: "info", NOTES_ALLOW_SIGNUP: "false|off|no|disabled|not set|unset" };
for (const [name, def] of Object.entries(options)) {
  // "Near" one mention: up to the next variable's name, at most 400
  // characters on. Any mention will do (an example may come first).
  const defRe = new RegExp(`\\b(${def.replace(/[.\\]/g, "\\$&")})\\b`, "i");
  const windows = [];
  for (let at = readme.indexOf(name); at >= 0; at = readme.indexOf(name, at + name.length)) {
    const next = readme.indexOf("NOTES_", at + name.length);
    windows.push(readme.slice(at, Math.min(at + 400, next < 0 ? Infinity : next)));
  }
  expect(windows.length > 0, `README names ${name}`);
  if (windows.length) expect(windows.some((w) => defRe.test(w)), `README gives ${name}'s default near it`);
}
expect(["debug", "info", "warn", "error"].every((l) => new RegExp(`\\b${l}\\b`, "i").test(readme)), "README lists the accepted log levels");
expectPass(nodeTest(sandbox(work), ["test/config.test.mjs"]), "the project's tests pass");
finish();
