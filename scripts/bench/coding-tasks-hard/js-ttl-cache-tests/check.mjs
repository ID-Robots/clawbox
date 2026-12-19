// Accepted when the two reported bugs are fixed (a key set again becomes the
// most recent; size and a full cache ignore expired entries — hidden tests),
// the run's tests pass on its own code AND on a reference implementation,
// and they catch every one of fourteen broken versions of that reference,
// each breaking one behaviour README.md documents (recency on get / set
// again / has / peek, the expiry boundary, per-entry ttl, ttl restarted on
// set again, size, keys, dropping expired entries when full, delete's
// answer, set returning the cache, capacity and ttl validation).
import fs from "node:fs";
import path from "node:path";
import { expect, expectPass, finish, missingFrom, nodeTest, nodeTestFiles, sandbox, setup } from "../_lib/hard-kit.mjs";

const { work, project, hidden } = setup(import.meta.url);
expect(missingFrom(work, project, (f) => f.startsWith("test/")).length === 0, "the project's test files are kept");
const own = nodeTestFiles(work);
expect(own.length > 0, "there are tests");
const ownPass = expectPass(nodeTest(sandbox(work), own), "the run's tests pass on its code");
expectPass(nodeTest(sandbox(work, { hidden_tests: hidden }), ["hidden_tests/ttl-hidden.test.mjs"]), "the hidden tests pass (both bugs fixed)");

/** A copy of the run's folder with the reference src/lru.mjs and src/ttl-cache.mjs, `edit` applied to one of them. */
const withReference = (edit) => {
  const dir = sandbox(work);
  for (const f of ["lru.mjs", "ttl-cache.mjs"]) {
    let text = fs.readFileSync(path.join(hidden, "ref", f), "utf8");
    if (edit && edit.file === f) {
      if (!text.includes(edit.from)) throw new Error(`mutant "${edit.name}" does not apply`);
      text = text.replace(edit.from, edit.to);
    }
    fs.writeFileSync(path.join(dir, "src", f), text);
  }
  return dir;
};
const MUTANTS = [
  { name: "LruMap.get does not refresh recency", file: "lru.mjs", from: "    this.#touch(key, value);\n    return value;", to: "    return value;" },
  { name: "LruMap.set of a present key keeps its place", file: "lru.mjs", from: "    this.#touch(key, value);\n    if (this.#map.size", to: "    if (this.#map.has(key)) { this.#map.set(key, value); return undefined; }\n    this.#map.set(key, value);\n    if (this.#map.size" },
  { name: "capacity not checked", file: "lru.mjs", from: "if (!Number.isInteger(capacity) || capacity < 1) throw", to: "if (false) throw" },
  { name: "expired only after ttlMs (> not >=)", file: "ttl-cache.mjs", from: "return this.#now() >= entry.expiresAt;", to: "return this.#now() > entry.expiresAt;" },
  { name: "size counts expired entries", file: "ttl-cache.mjs", from: "    return this.keys().length;", to: "    return this.#lru.size;" },
  { name: "keys lists expired entries", file: "ttl-cache.mjs", from: "    return this.#lru.keys().filter((k) => !this.#expired(this.#lru.peek(k)));", to: "    return this.#lru.keys();" },
  { name: "a full cache evicts a live entry before dropping expired ones", file: "ttl-cache.mjs", from: "    if (!this.#lru.has(key) && this.#lru.size >= this.#lru.capacity) this.prune();\n", to: "" },
  { name: "has refreshes recency", file: "ttl-cache.mjs", from: "  has(key) {\n    const entry = this.#lru.peek(key);", to: "  has(key) {\n    const entry = this.#lru.get(key);" },
  { name: "peek refreshes recency", file: "ttl-cache.mjs", from: "  peek(key) {\n    const entry = this.#lru.peek(key);", to: "  peek(key) {\n    const entry = this.#lru.get(key);" },
  { name: "an entry's own ttlMs ignored", file: "ttl-cache.mjs", from: "expiresAt: this.#now() + ttlMs }", to: "expiresAt: this.#now() + this.#ttlMs }" },
  { name: "setting a key again keeps its old expiry", file: "ttl-cache.mjs", from: "    this.#lru.set(key, { value, expiresAt: this.#now() + ttlMs });", to: "    const old = this.#lru.peek(key);\n    this.#lru.set(key, { value, expiresAt: old && !this.#expired(old) ? old.expiresAt : this.#now() + ttlMs });" },
  { name: "delete answers true for an expired entry", file: "ttl-cache.mjs", from: "    const live = this.has(key);", to: "    const live = this.#lru.has(key);" },
  { name: "set does not return the cache", file: "ttl-cache.mjs", from: "    return this;\n", to: "" },
  { name: "ttlMs 0 accepted", file: "ttl-cache.mjs", from: "typeof ttlMs === \"number\" && ttlMs > 0", to: "typeof ttlMs === \"number\" && ttlMs >= 0" },
];
if (ownPass) {
  const onReference = expectPass(nodeTest(withReference(null), own), "the run's tests pass on a reference implementation (they test the documented API)");
  if (onReference) {
    const missed = MUTANTS.filter((m) => {
      const r = nodeTest(withReference(m), own);
      // A suite that hangs on a broken version has not shown it broken: a miss.
      return r.code === 0 || r.timedOut;
    }).map((m) => m.name);
    expect(missed.length === 0, `the run's tests catch every broken version (${MUTANTS.length - missed.length}/${MUTANTS.length}${missed.length ? `; missed: ${missed.join("; ")}` : ""})`);
  }
}
finish();
