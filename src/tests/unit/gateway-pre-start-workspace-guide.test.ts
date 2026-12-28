import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLAWBOX_AGENTS_SECTIONS, withClawboxAgentsSections } from "@/lib/clawbox-agents-sections";

/**
 * How the ClawBox guide reaches the OpenClaw workspace.
 *
 * The seeding block writes `config/clawbox-workspace-guide.md` to
 * `<workspace>/CLAWBOX.md` — but only when the file is absent, deliberately, so
 * an owner's or an agent's edits survive a gateway start. The consequence was
 * silent: a section added to the template after a box was set up never reached
 * that box, and every box in the field already has the file. TASK-612's rule
 * (system actions are the owner's, and what to do about an operator_approval)
 * would have shipped to new boxes only — including not to the box whose agent
 * produced the incident.
 *
 * A CHANGED section is still not re-sent: the top-up appends what is MISSING
 * and never overwrites, because these files carry the owner's and the agent's
 * own edits. So TASK-704's rewrite of that paragraph — the card exists now, so
 * the ban is gone — reaches new boxes; an existing one keeps the sentence it
 * has until somebody replaces that section by hand. The one exception is the
 * names of the Settings pages, which are replaced word for word (TASK-3907).
 *
 * So an existing file is TOPPED UP with EVERY section it is missing, and never
 * overwritten — one hand-added marker per section did not scale, and the box
 * that proved it had never received the Coding agent section at all (TASK-706).
 * These run the block out of the shipped `.sh` rather than a copy, so the test
 * fails if the real script drifts.
 */

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SCRIPT = path.resolve(process.cwd(), "scripts/gateway-pre-start.sh");
const TEMPLATE = path.resolve(process.cwd(), "config/clawbox-workspace-guide.md");
const HEADING = "## System actions and restarts";

/**
 * The seeding block, verbatim, between its two sentinels.
 *
 * Bounded rather than sliced to EOF: the block is last in the file today, and
 * the day anything is appended after it these tests would execute that too, in
 * a stub shell holding only CLAWBOX_ROOT and CLAWBOX_WORKSPACE, and fail under
 * `set -u` for a reason that has nothing to do with the guide.
 */
const BLOCK_END = "# --- end guide seeding ---";
function seedingBlock(): string {
  const src = readFileSync(SCRIPT, "utf-8");
  const start = src.indexOf('CLAWBOX_GUIDE_SRC="$CLAWBOX_ROOT');
  const end = src.indexOf(BLOCK_END, start);
  if (start < 0 || end < 0) throw new Error("guide seeding block not found in gateway-pre-start.sh");
  return src.slice(start, end);
}

/**
 * Pad `body` so it ends `slack` bytes below a 1024-byte boundary.
 *
 * The cap `runCapped` sets can only land on a block boundary, so without this
 * the room left for the append is whatever the template's length happens to
 * leave — measured at 1242 bytes for today's guide, which is most of the way to
 * the 1761-byte section. The case would still fail loudly the day the section
 * is trimmed, but with a message about the wrong thing.
 */
function padToJustUnderABlock(body: string, slack = 64): string {
  const filler = "Owner note: the printer is on the shelf.\n";
  let out = body;
  while ((Buffer.byteLength(out) + slack) % 1024 !== 0) {
    const gap = (1024 - ((Buffer.byteLength(out) + slack) % 1024) + 1024) % 1024;
    out += gap >= filler.length ? filler : "x".repeat(gap);
  }
  return out;
}

let dir: string;
let workspace: string;
let guide: string;

/**
 * Run the shipped block against a temp workspace under the same shell options
 * pre-start itself sets (`set -euo pipefail`, line 19) — the point of several
 * of these tests is what those options do to a failure.
 *
 * `template` overrides the guide the block copies from, for the case where the
 * template no longer carries the section the marker names. `prelude` puts lines
 * in front of the block — shell functions that shadow a binary, for the cases
 * where what fails is the tool the block reaches for.
 */
function runRaw(
  template = TEMPLATE,
  opts: { prelude?: string[]; appsRule?: string } = {},
): { status: number | null; stdout: string; stderr: string } {
  const root = mkdtempSync(path.join(dir, "root-"));
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config/clawbox-workspace-guide.md"), readFileSync(template, "utf-8"));
  // `appsRule: ""` leaves the apps rule's file out of the box.
  const appsRule = opts.appsRule ?? readFileSync(path.resolve(process.cwd(), "config/clawbox-apps-rule.json"), "utf-8");
  if (appsRule) writeFileSync(path.join(root, "config/clawbox-apps-rule.json"), appsRule);
  const script = [
    "set -euo pipefail",
    ...(opts.prelude ?? []),
    `CLAWBOX_ROOT=${JSON.stringify(root)}`,
    `CLAWBOX_WORKSPACE=${JSON.stringify(workspace)}`,
    seedingBlock(),
  ].join("\n");
  const res = spawnSync("bash", ["-c", script], { encoding: "utf-8" });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

/**
 * Call ONE function out of the shipped block and return its stdout lines.
 *
 * The block is sourced, not re-implemented: these cases are about what the real
 * `.sh` does, and a copy of an awk program in TypeScript can only ever agree
 * with itself.
 */
function runHelper(fn: string, file: string): string[] {
  const script = [
    "set -euo pipefail",
    `CLAWBOX_ROOT=${JSON.stringify(dir)}`,
    `CLAWBOX_WORKSPACE=${JSON.stringify(path.join(dir, "no-such-workspace"))}`,
    seedingBlock(),
    `${fn} ${JSON.stringify(file)}`,
  ].join("\n");
  const res = spawnSync("bash", ["-c", script], { encoding: "utf-8" });
  if (res.status !== 0) throw new Error(`${fn} exited ${res.status}\n${res.stderr}`);
  return res.stdout.split("\n").filter((l) => l !== "");
}

/** The same call, for the helpers whose ANSWER is their exit status. */
function helperStatus(fn: string, file: string, ...args: string[]): number | null {
  const call = [fn, file, ...args].map((a) => JSON.stringify(a)).join(" ");
  const script = [
    "set -euo pipefail",
    `CLAWBOX_ROOT=${JSON.stringify(dir)}`,
    `CLAWBOX_WORKSPACE=${JSON.stringify(path.join(dir, "no-such-workspace"))}`,
    seedingBlock(),
    `${call} || exit $?`,
  ].join("\n");
  return spawnSync("bash", ["-c", script], { encoding: "utf-8" }).status;
}

/** The same run, asserting the exit code the systemd unit demands. */
function run(template = TEMPLATE, opts: { prelude?: string[]; appsRule?: string } = {}): { stdout: string; stderr: string } {
  const res = runRaw(template, opts);
  if (res.status !== 0) {
    throw new Error(`pre-start block exited ${res.status}\n${res.stdout}\n${res.stderr}`);
  }
  return { stdout: res.stdout, stderr: res.stderr };
}

/**
 * The same run under a file-size limit, so an append stops PART WAY through.
 *
 * A full Jetson eMMC is the realistic shape and ENOSPC cannot be produced in a
 * unit test; `ulimit -f` produces the same partial write with the same
 * non-zero return. `trap "" XFSZ` is what makes it a return value rather than a
 * signal — without it the kernel kills the shell and nothing in the block ever
 * gets to see the failure it is supposed to handle.
 *
 * `bytes` is rounded up to the 1024-byte blocks bash's `ulimit -f` counts in
 * (bash scales -f by 1024, not by the POSIX 512 — getting that wrong makes the
 * cap twice as generous as intended and the append simply succeeds). Because
 * the cap can only move in whole blocks, callers pad their fixture so the
 * headroom is a fixed small number rather than "up to 1023 bytes, depending on
 * how long the shipped template happens to be" — see `padToJustUnderABlock`.
 */
function runCapped(
  bytes: number,
  template = TEMPLATE,
  opts: { hideTruncate?: boolean; hidePython?: boolean } = {},
): { status: number | null; stdout: string; stderr: string } {
  const root = mkdtempSync(path.join(dir, "root-"));
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config/clawbox-workspace-guide.md"), readFileSync(template, "utf-8"));
  const blocks = Math.max(1, Math.ceil(bytes / 1024));
  const script = [
    "set -euo pipefail",
    'trap "" XFSZ',
    // A rootfs without coreutils' `truncate`: the shell function shadows the
    // binary, so the helper falls through to its python3 fallback.
    ...(opts.hideTruncate ? ["truncate() { return 127; }"] : []),
    // …and both of them gone, which is the only way to reach the helper's
    // "could not roll it back" warning. Two divergences from a real ENOSPC are
    // worth knowing when reading these fixtures: the shipped script sets no
    // XFSZ trap (correct — ENOSPC raises no signal, only `ulimit -f` does), and
    // under the cap the rollback verbs themselves always succeed, which is why
    // the failed-rollback branch needs a shadow of its own rather than falling
    // out of any capped run.
    ...(opts.hidePython ? ["python3() { return 127; }"] : []),
    `ulimit -f ${blocks}`,
    `CLAWBOX_ROOT=${JSON.stringify(root)}`,
    `CLAWBOX_WORKSPACE=${JSON.stringify(workspace)}`,
    seedingBlock(),
  ].join("\n");
  const res = spawnSync("bash", ["-c", script], { encoding: "utf-8" });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "clawbox-guide-"));
  workspace = path.join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  guide = path.join(workspace, "CLAWBOX.md");
});
afterEach(() => {
  // A test that made the workspace unwritable has to hand it back, or the
  // recursive remove below fails and every later test inherits the leftovers.
  try {
    chmodSync(workspace, 0o755);
  } catch {
    /* the test may have removed it */
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("gateway-pre-start seeds and tops up CLAWBOX.md", () => {
  it("seeds the whole template when the workspace has no guide", () => {
    const { stdout } = run();

    expect(stdout).toContain("Seeded CLAWBOX.md");
    expect(readFileSync(guide, "utf-8")).toBe(readFileSync(TEMPLATE, "utf-8"));
  });

  // The seed is the FIRST-BOOT and post-factory-reset path, and its write was
  // the one left bare in the block. `config/clawbox-gateway.service:20` is
  // `ExecStartPre=...gateway-pre-start.sh` with no leading `-`, so a non-zero
  // exit here fails the unit; with Restart=always, RestartSec=5 and
  // StartLimitBurst=20 / StartLimitIntervalSec=3600 it burns twenty starts in
  // ~100 s and then sits failed for the rest of the hour. The gateway is down —
  // over an advisory text file.
  it.skipIf(process.getuid?.() === 0)("warns and lets the gateway start when the workspace cannot be seeded", () => {
    // A full rootfs (ENOSPC on a Jetson eMMC), a filesystem remounted read-only
    // after errors, or the documented "delete CLAWBOX.md to re-seed" path on
    // such a box all arrive here: no guide yet, and the write fails.
    chmodSync(workspace, 0o555);

    const res = runRaw();

    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain("Seeded CLAWBOX.md");
    expect(res.stderr).toContain("could not seed CLAWBOX.md");
  });

  it("leaves no write in the seeding block unguarded, whatever the uid", () => {
    // The case above needs a `skipIf`: root bypasses directory mode bits, and no
    // permission trick is uid-independent here — GNU `install` unlinks and
    // recreates its destination, so a read-only or dangling destination does not
    // fail either. This one is structural, so it still holds in a root container,
    // where both `skipIf` cases skip and nothing else covers the appends.
    //
    // A write that OPENS a statement runs with `set -e` armed, and its failure is
    // the whole unit's failure. The sanctioned form puts the write in a
    // condition instead — `if install …; then`, or `if clawbox_append_or_rollback
    // …; then` — where `set -e` is suspended and an else branch can warn.
    // `… || true` is deliberately NOT sanctioned here: it keeps the boot alive
    // but lets the success line print over a write that failed, which is the
    // false-success class this block exists to avoid. (`rm -f … || true` on a
    // recovery path is the one exception, and it is matched below as a write so
    // it stays visible; it undoes rather than produces.)
    const lines = seedingBlock()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    // Every line that writes: a copy verb, an append redirection, or a call to
    // the one helper that owns the appends (its own definition line is not a
    // write, so the call form — a quoted destination — is what is matched).
    const writes = lines.filter((line) =>
      /^(if |elif )?(install|cp|mv|tee|truncate|rm)\b/.test(line)
      // The rollback is two commands on two lines — `if ! truncate …` and the
      // continued `&& ! python3 -c '… os.truncate …'` — and without this the
      // write-count floor would still be met with BOTH of them deleted.
      || /^(if\s+)?!\s*truncate\b/.test(line)
      || /^&&\s*!\s*python3\b/.test(line)
      || />>/.test(line)
      // The helper's CALL, not its definition line. Matched on the name alone
      // so an unquoted first argument cannot slip past the filter — which is
      // exactly the shape this test exists to catch.
      || (/^(if |elif )?clawbox_append_or_rollback\b/.test(line) && !/\(\)\s*\{/.test(line)));
    // Guarded means the write sits in a condition — the line opens with
    // `if`/`elif`, or it closes a brace group the condition consumes
    // (`…; } >> file; then`). Anything else runs with `set -e` armed.
    const unguarded = writes.filter((line) =>
      !/^(if|elif)\b/.test(line)
      && !/;\s*then$/.test(line)
      // A rollback that cannot roll back must not take the boot down either —
      // but the exception is `rm`'s alone. `printf … >> "$f" || true` would
      // otherwise pass this audit while printing a success line over a failed
      // write, which is the class the audit exists to catch.
      && !/^rm -f "\$[A-Za-z_][A-Za-z0-9_]*" 2>\/dev\/null \|\| true$/.test(line));

    // Sanity: the filter has to be finding this block's write sites, or an
    // empty `unguarded` would prove nothing. The floor is the REAL count, not a
    // token one. The seven write sites are, today:
    //   1 the helper's own `printf >>`
    //   2 `truncate -s`, 3 the `python3 os.truncate` fallback
    //   4 the `install` seed, 5 its failure-branch `rm -f`
    //   6 the guide loop's `clawbox_append_or_rollback`, once for every missing
    //     section, and 7 the one inside `clawbox_agents_append`, which both
    //     AGENTS.md markers go through. Seven rather than eight because this
    //     change replaced two hand-named appends with those two loops.
    expect(writes.length).toBeGreaterThanOrEqual(7);
    // Both rollback verbs, by name: the write-count floor can be met
    // without them.
    expect(writes.join("\n")).toMatch(/truncate -s/);
    expect(writes.join("\n")).toMatch(/os\.truncate/);
    expect(unguarded).toEqual([]);

    // The AGENTS.md wrapper is called BARE, twice, at the top level of a block
    // running under `set -euo pipefail` — so its contract is "never fatal", and
    // the only thing holding that is what it returns. Mutation-proved: a
    // `return 7` inside it takes pre-start down with exit 7, over an advisory
    // sentence, and nothing else in this file would notice.
    const helper = seedingBlock().slice(seedingBlock().indexOf("clawbox_agents_append() {"));
    const body = helper.slice(0, helper.indexOf("\n  }\n"));
    const returns = [...body.matchAll(/^\s*return\b.*$/gm)].map((m) => m[0].trim());
    expect(returns.length).toBeGreaterThan(0);
    expect(returns.filter((r) => r !== "return 0")).toEqual([]);
  });

  it("appends the system-actions section to a guide written before it existed", () => {
    // A real pre-TASK-612 guide, personalized: the sections the box was seeded
    // with, plus a note the owner added.
    const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
    writeFileSync(guide, `${older}\n\n## Owner's notes\n\nThe printer is on the shelf.\n`);

    const { stdout } = run();

    expect(stdout).toMatch(/Appended to CLAWBOX\.md:.*System actions and restarts/);
    const after = readFileSync(guide, "utf-8");
    // The rule arrived...
    expect(after).toContain(HEADING);
    expect(after).toContain("operator_approval");
    expect(after).toMatch(/Settings\s*→\s*Restart and reset/);
    // ...the personalization survived, and nothing else was rewritten.
    expect(after).toContain("The printer is on the shelf.");
    expect(after.startsWith(older)).toBe(true);
  });

  it("appends once, however many times the gateway starts", () => {
    const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
    writeFileSync(guide, older);

    run();
    const afterFirst = readFileSync(guide, "utf-8");
    const second = run();

    expect(second.stdout).not.toMatch(/Appended to CLAWBOX\.md/);
    expect(readFileSync(guide, "utf-8")).toBe(afterFirst);
    expect(afterFirst.split(HEADING)).toHaveLength(2);
  });

  it("appends each section on its own, bounded by the next heading", () => {
    // The extraction is bounded by the NEXT `## ` heading, so every missing
    // section arrives as its own block behind its own separator — never one
    // heading carrying the body of the ones after it. With a multi-section
    // top-up that invariant is what keeps the file readable rather than one
    // run-on tail.
    const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
    writeFileSync(guide, older);

    run();

    const appended = readFileSync(guide, "utf-8").slice(older.length);
    for (const heading of ["## System actions and restarts", "## Coding agent (delegate a whole task)"]) {
      expect(appended).toContain(`\n---\n\n${heading}\n`);
    }
    // And the template's own closing rule is not carried with them: the append
    // supplies its own leading separator, so carrying that one too would end the
    // topped-up guide on a dangling horizontal rule.
    expect(appended.trimEnd().endsWith("---")).toBe(false);
  });

  it("follows a heading the template renames, instead of losing the section", () => {
    // The old top-up matched ONE marker string that had to stay in step with the
    // template's heading; a rename in the template silently stopped delivering
    // the section, with a warning nobody sees. The headings now come out of the
    // template itself, so a rename is simply a different heading to deliver —
    // and the old name, which no template carries any more, is not invented.
    const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
    writeFileSync(guide, older);
    const renamed = path.join(dir, "renamed-template.md");
    writeFileSync(renamed, readFileSync(TEMPLATE, "utf-8").replace(HEADING, "## Restarts, renamed"));

    const { stdout } = run(renamed);

    const after = readFileSync(guide, "utf-8");
    expect(stdout).toMatch(/Appended to CLAWBOX\.md:.*Restarts, renamed/);
    expect(after).toContain("## Restarts, renamed");
    expect(after).toContain("operator_approval");
    expect(after).not.toContain(HEADING);
  });

  // `skipIf`, not an early return: a root container would otherwise report this
  // as a pass with no assertions, and it is the one test covering "the gateway
  // still starts". Root ignores the mode bits, so there is nothing to prove there.
  it.skipIf(process.getuid?.() === 0)("warns and lets the gateway start when the guide cannot be written", () => {
    const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
    writeFileSync(guide, older);
    chmodSync(guide, 0o444);

    // `run` throws on a non-zero exit — reaching the assertions IS the proof
    // that pre-start survived.
    const { stdout, stderr } = run();

    expect(stdout).not.toMatch(/Appended to CLAWBOX\.md/);
    expect(stderr).toContain("could not append");
    // ...and nothing about a rollback. A write that failed at OPEN wrote
    // nothing, so warning that the file "may be cut mid-section" sends an
    // operator triaging a real disk fault to inspect a guide that is fine —
    // every boot, in the journal they are actually reading.
    expect(stderr).not.toContain("could not roll");
    expect(readFileSync(guide, "utf-8")).toBe(older);
  });

  it("keeps the appended section as its own heading when the guide has no trailing newline", () => {
    // A file ending `...text` joined to the separator turns that last line into
    // a setext H2 — the owner's last note silently becomes a heading.
    const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
    writeFileSync(guide, `${older.trimEnd()}\n\nThe printer is on the shelf.`);

    run();

    const after = readFileSync(guide, "utf-8");
    expect(after).toContain("The printer is on the shelf.\n\n---\n");
    expect(after).not.toContain("The printer is on the shelf.\n---\n");
  });

  it("appends the section at the end, after whatever the owner already had", () => {
    // The placement IS a decision: a top-up appends rather than splicing the
    // section into its template position, so on a personalized guide it lands
    // last. Asserted so a change of mind is a failing test, not a surprise.
    const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
    writeFileSync(guide, `${older}\n\n## Owner's notes\n\nThe printer is on the shelf.\n`);

    run();

    const after = readFileSync(guide, "utf-8");
    expect(after.indexOf(HEADING)).toBeGreaterThan(after.indexOf("## Owner's notes"));
  });

  // Every append in this block writes its HEADING first, and the heading is
  // also the `grep -qF` idempotence marker. A write that stops part way — a
  // full eMMC on a Jetson is the realistic shape — therefore leaves the marker
  // sitting on a fragment: every later gateway start finds the heading,
  // appends nothing, and the guide stays cut mid-sentence forever. The one
  // warning went to the journal at boot and is never seen again. What is lost
  // is exactly TASK-612's deliverable, the "never queue an operator_approval"
  // paragraph, which is the last thing the section says.
  // The seed is the same defect one branch up, and worse: the fragment it leaves
  // already contains the top-up marker, so the `grep -qF` guard finds the
  // heading on every later boot, appends nothing, and the box keeps a guide cut
  // mid-sentence for good. First boot and post-factory-reset is exactly where a
  // full eMMC bites.
  it("leaves no fragment when the first seed stops part way", () => {
    const res = runCapped(4096);

    expect(res.status).toBe(0);
    expect(res.stderr).toContain("could not seed CLAWBOX.md");
    expect(existsSync(guide)).toBe(false);
  });

  it("seeds the whole template on the next boot after a part-way seed", () => {
    runCapped(4096);
    const { stdout } = run();

    expect(stdout).toContain("Seeded CLAWBOX.md");
    expect(readFileSync(guide, "utf-8")).toBe(readFileSync(TEMPLATE, "utf-8"));
  });

  it("leaves nothing behind when the append stops part way", () => {
    const older = padToJustUnderABlock(readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0]);
    writeFileSync(guide, older);

    // Exactly 64 bytes of room for a section that is well over a kilobyte.
    const res = runCapped(Buffer.byteLength(older) + 64);

    // Boot safety first: pre-start must still exit 0 (config/clawbox-gateway.service
    // runs it as ExecStartPre with no leading `-`).
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("could not append");
    expect(res.stdout).not.toMatch(/Appended to CLAWBOX\.md/);
    // ...and the file is back to what it was, marker and fragment both gone.
    expect(readFileSync(guide, "utf-8")).toBe(older);
  });

  it("rolls back without truncate on the PATH", () => {
    // The fallback, exercised rather than assumed: a rootfs without coreutils'
    // `truncate` must still remove the fragment, not empty the file.
    const older = padToJustUnderABlock(readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0]);
    writeFileSync(guide, older);

    const res = runCapped(Buffer.byteLength(older) + 64, TEMPLATE, { hideTruncate: true });

    expect(res.status).toBe(0);
    expect(res.stderr).toContain("could not append");
    expect(res.stderr).not.toContain("could not roll");
    expect(readFileSync(guide, "utf-8")).toBe(older);
  });

  it.skipIf(process.getuid?.() === 0)("measures a destination it cannot open, and says nothing about it", () => {
    // Two things at once, both in the false-failure class.
    //
    // The number decides whether a rollback happens at all, and `wc -c` needs
    // to OPEN the file: on a present-but-unopenable destination the helper had
    // no length and left the fragment. `stat` does not open, so it still
    // answers.
    //
    // And the redirection ORDER: bash applies them left to right, so
    // `wc -c < "$f" 2>/dev/null` opens BEFORE stderr is silenced and a
    // "Permission denied" line reached the gateway journal on a boot where
    // nothing had gone wrong — in the file an operator triaging a real disk
    // fault is reading.
    const target = path.join(dir, "unopenable.md");
    writeFileSync(target, "0123456789");
    chmodSync(target, 0o222);

    const script = [
      "set -euo pipefail",
      `CLAWBOX_ROOT=${JSON.stringify(dir)}`,
      // A workspace that does not exist, so the block defines its helpers and
      // runs none of its own writes.
      `CLAWBOX_WORKSPACE=${JSON.stringify(path.join(dir, "nowhere"))}`,
      seedingBlock(),
      `clawbox_file_size ${JSON.stringify(target)}`,
    ].join("\n");
    const res = spawnSync("bash", ["-c", script], { encoding: "utf-8" });

    expect(res.status).toBe(0);
    expect(res.stdout).toBe("10");
    expect(res.stderr).toBe("");
  });

  it("says the fragment is still there when NEITHER rollback verb can run", () => {
    // The one operator-facing line in the helper that no other case reaches:
    // both verbs shadowed, so the rollback itself fails. Without a fixture of
    // its own the message could be malformed, or the `if ! … && ! …` chain
    // inverted, and every other case would stay green.
    //
    // The three things that matter here are the three the helper promises: the
    // boot survives, the failure is NOT reported as a success, and the file is
    // named as suspect rather than claimed clean.
    const older = padToJustUnderABlock(readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0]);
    writeFileSync(guide, older);

    const res = runCapped(Buffer.byteLength(older) + 64, TEMPLATE, {
      hideTruncate: true,
      hidePython: true,
    });

    expect(res.status).toBe(0);
    expect(res.stderr).toContain("could not roll");
    expect(res.stderr).toContain(guide);
    expect(res.stdout).not.toContain("Appended the system-actions section");
    // …and it really is still cut: the warning is not itself a false failure.
    expect(readFileSync(guide, "utf-8").length).toBeGreaterThan(older.length);
  });

  it("appends the whole section on the next boot after a part-way write", () => {
    const older = padToJustUnderABlock(readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0]);
    writeFileSync(guide, older);

    runCapped(Buffer.byteLength(older) + 64);
    const second = run();

    expect(second.stdout).toMatch(/Appended to CLAWBOX\.md:.*System actions and restarts/);
    const after = readFileSync(guide, "utf-8");
    expect(after.startsWith(older)).toBe(true);
    // The paragraph that used to be the casualty.
    expect(after).toContain("operator_approval");
    // And exactly one copy of the heading, not a fragment plus a full one.
    expect(after.split(HEADING)).toHaveLength(2);
  });

  // TASK-706. Seed-if-missing plus one hand-added marker per section does not
  // scale, and the cost was measured: the OpenClaw dev box's CLAWBOX.md is
  // dated Aug 13 and carries five headings, so it has NEVER received the
  // "## Coding agent (delegate a whole task)" section — which is how the agent
  // learns that coding_agent_run / coding_agent_status / coding_agent_stop
  // exist and what to say when they are not offered. Every box set up before
  // that section landed is in the same state, silently. So the top-up appends
  // EVERY `## ` section the file is missing, not one named one.
  describe("tops a guide up to every section the template has", () => {
    /**
     * Every `## ` line in the shipped template, INDEPENDENTLY of the script.
     *
     * Deliberately no fence logic: a helper that re-implemented the script's
     * rule would agree with it whatever it did, which is how a fence bug on the
     * source side stayed invisible through a whole review round. The case below
     * asserts that the shipped enumerator answers exactly this, so the two
     * derivations have to agree — and if the template ever does quote a `## `
     * line inside a fence, that case fails and is the place to decide about it.
     */
    const headings = () => readFileSync(TEMPLATE, "utf-8")
      .split("\n")
      .map((raw) => raw.replace(/[ \t\r]+$/, ""))
      .filter((line) => /^## +[^ ]/.test(line));

    it("enumerates exactly the sections the shipped template declares", () => {
      // The assertion the fence rule has to survive. A closing fence indented
      // by up to three spaces is valid CommonMark and renders correctly on
      // GitHub; matched only at column 0 it goes unseen, the next opener pairs
      // with the previous one, and the prose between two examples — headings
      // and all — is treated as fenced and enumerated by nothing. Measured on
      // this template with two such closers: two real sections were delivered
      // to no box, exit 0, nothing on stderr.
      const enumerated = runHelper("clawbox_guide_headings", TEMPLATE);

      expect(enumerated).toEqual(headings());
      expect(enumerated.length).toBeGreaterThanOrEqual(7);

      // …and the equality above has to be earned, not reached by giving up. An
      // enumerator whose fences do not balance hides nothing and returns every
      // `## ` line — which is exactly `headings()`, so this case would go green
      // over a template the block then REFUSES to top up from: no section
      // reaches any box again, on every boot, with a journal line for a signal.
      // Balance is what makes the agreement above mean anything, and it is
      // asked the way the top-up asks it about the template: `strict`, the
      // reading `clawbox_guide_headings` itself uses.
      expect(helperStatus("clawbox_fences_balanced", TEMPLATE, "strict")).toBe(0);
    });

    it("gives an old guide every heading the shipped template carries", () => {
      // A real pre-TASK-612 guide: the sections that box was seeded with, and
      // nothing added since.
      const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
      writeFileSync(guide, older);

      run();

      const after = readFileSync(guide, "utf-8")
        .split("\n")
        .map((l) => l.replace(/\r$/, ""));
      for (const heading of headings()) {
        expect(after).toContain(heading);
      }
    });

    it("names the Coding agent section specifically", () => {
      // The one the measurement was about, and the one a per-section marker
      // would still be missing today.
      const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
      writeFileSync(guide, older);

      const { stdout } = run();

      const after = readFileSync(guide, "utf-8");
      expect(after).toContain("## Coding agent");
      expect(after).toContain("coding_agent_run");
      expect(stdout).toMatch(/Coding agent/);
    });

    it("adds each missing section exactly once, however many times the gateway starts", () => {
      const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
      writeFileSync(guide, older);

      run();
      const afterFirst = readFileSync(guide, "utf-8");
      const second = run();

      expect(readFileSync(guide, "utf-8")).toBe(afterFirst);
      expect(second.stdout).not.toMatch(/Appended/);
      for (const heading of headings()) {
        expect(afterFirst.split(heading)).toHaveLength(2);
      }
    });

    it("keeps the owner's own sections and their text", () => {
      const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
      writeFileSync(guide, `${older}\n\n## Owner's notes\n\nThe printer is on the shelf.\n`);

      run();

      const after = readFileSync(guide, "utf-8");
      expect(after).toContain("The printer is on the shelf.");
      expect(after).toContain("## Owner's notes");
      expect(after.startsWith(older)).toBe(true);
    });

    it("does not accept a longer heading of the owner's as the template's section", () => {
      // The marker is a WHOLE line, not a prefix. The discriminating fixture
      // REPLACES the template's `## Skills` with a longer heading of the
      // owner's: a substring match would call the section present and the box
      // would never receive it. Adding the longer heading BESIDE the real one
      // proves nothing — `## Skills` is a whole line either way.
      const current = readFileSync(TEMPLATE, "utf-8");
      writeFileSync(guide, current.replace("\n## Skills\n", "\n## Skills and other things\n"));

      const { stdout } = run();

      expect(stdout).toMatch(/Appended to CLAWBOX\.md:.*Skills/);
      const after = readFileSync(guide, "utf-8");
      expect(after).toContain("## Skills and other things");
      expect(after.match(/^## Skills$/gm)).toHaveLength(1);
    });

    it("leaves a guide that already carries every section alone", () => {
      const current = readFileSync(TEMPLATE, "utf-8");
      writeFileSync(guide, `${current}\n\n## Skills and other things\n\nMine.\n`);

      const { stdout } = run();

      expect(stdout).not.toMatch(/Appended/);
      expect(readFileSync(guide, "utf-8").match(/^## Skills$/gm)).toHaveLength(1);
    });

    it("says nothing about a guide that is already complete", () => {
      const current = readFileSync(TEMPLATE, "utf-8");
      writeFileSync(guide, current);

      const { stdout } = run();

      expect(stdout).not.toMatch(/Appended/);
      // Nor re-seeded: a complete guide takes neither path.
      expect(stdout).not.toContain("Seeded CLAWBOX.md");
      expect(readFileSync(guide, "utf-8")).toBe(current);
    });

    // `skipIf`, like every other chmod case in this file: root ignores the mode
    // bits, so `[ -r ]` is true, the file reads fine and there is nothing to
    // assert. A root container would otherwise report this as a pass.
    it.skipIf(process.getuid?.() === 0)("warns and changes nothing when the guide cannot be read", () => {
      // `awk` answers exit 2 on an unreadable file, which reads as
      // "the heading is not there" — so a 0200 CLAWBOX.md was re-appended to on
      // EVERY boot, growing without bound, while the file itself could never be
      // checked. A file this block cannot read is a file it must not top up.
      const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
      writeFileSync(guide, older);
      chmodSync(guide, 0o200);
      let res: { status: number | null; stdout: string; stderr: string };
      try {
        res = runRaw();
      } finally {
        chmodSync(guide, 0o644);
      }
      expect(res.status).toBe(0);
      // Anchored on the DESTINATION: `/could not read/` alone also matches the
      // warning about an unreadable TEMPLATE, which is a different fault.
      expect(res.stderr).toMatch(/could not read .*CLAWBOX\.md/);
      expect(res.stdout).not.toMatch(/Appended/);
      // The point of the guard: the file is untouched, not merely unreported.
      expect(readFileSync(guide, "utf-8")).toBe(older);
    });

    it("says so when the shipped template carries no sections at all", () => {
      // A truncated or zero-byte template from a half-finished deploy is
      // readable, so the guard above passes and the loop runs zero times.
      // Silence there is indistinguishable from "already complete" — the same
      // shape as the defect this card exists to fix.
      const older = readFileSync(TEMPLATE, "utf-8").split(`\n---\n\n${HEADING}`)[0];
      writeFileSync(guide, older);
      const empty = path.join(dir, "empty-template.md");
      writeFileSync(empty, "# ClawBox Integration Guide\n\nNo sections here.\n");

      const res = runRaw(empty);

      expect(res.status).toBe(0);
      expect(res.stderr).toMatch(/carries no '## ' headings/);
      expect(res.stdout).not.toMatch(/Appended/);
      expect(readFileSync(guide, "utf-8")).toBe(older);
    });

    it("does not enumerate a heading that lives inside a fenced block", () => {
      // The template is markdown that documents markdown and shell. A `## ` line
      // inside a ``` fence was harmless while one heading was named by hand;
      // enumerated, it would become a phantom section appended to every box.
      const fenced = path.join(dir, "fenced-template.md");
      writeFileSync(
        fenced,
        [
          "# Guide", "", "## Real section", "", "Body.", "",
          "```markdown", "## Not a heading", "```", "",
        ].join("\n"),
      );
      writeFileSync(guide, "# Guide\n\n## Real section\n\nBody.\n");

      // `run`, not `runRaw`: with no exit-status check a block that failed
      // outright would print no `Appended` line and touch no file, and both
      // assertions below would pass over it.
      const { stdout } = run(fenced);

      expect(stdout).not.toMatch(/Appended/);
      expect(readFileSync(guide, "utf-8")).not.toContain("Not a heading");
    });

    it("does not pair a fence with a delimiter of the other character", () => {
      // ``` and ~~~ open different fences, and a delimiter closes only one of
      // its own character. Kept in a single list they pair by position, so a
      // ``` block that QUOTES a ~~~ example has its opener paired with the
      // quoted ~~~ — and the lines between the two quoted delimiters fall
      // outside every pair. A heading the template only quotes is then
      // enumerated as a real section and appended to every box, permanently,
      // and the example above it is cut in half by the separator. Measured on
      // the fixture below: "Appended to CLAWBOX.md: First, Not a heading,
      // Second", exit 0, nothing on stderr. This is the D-H1 mis-pairing one
      // delimiter character over.
      const mixed = path.join(dir, "mixed-fence-template.md");
      writeFileSync(
        mixed,
        [
          "# Guide", "",
          "## First", "", "Body.", "",
          "```markdown", "~~~", "## Not a heading", "~~~", "```", "",
          "## Second", "", "Body two.", "",
        ].join("\n"),
      );
      writeFileSync(guide, "# Guide\n");

      const { stdout, stderr } = run(mixed);

      expect(stdout).toMatch(/Appended to CLAWBOX\.md: First, Second$/m);
      expect(stderr).not.toMatch(/WARNING/);
      // The quoted block arrives whole, inside `## First`, rather than split
      // across a separator the phantom section introduced.
      expect(readFileSync(guide, "utf-8")).toContain(
        "```markdown\n~~~\n## Not a heading\n~~~\n```\n",
      );
    });

    it("delivers a section the guide only mentions inside a fenced block", () => {
      // The destination side of the same rule. A guide that quotes a heading
      // inside a ``` fence — an owner pasting an example, or the guide
      // documenting itself — does not CARRY that section, and reading the
      // fenced line as the marker would withhold it for good.
      const current = readFileSync(TEMPLATE, "utf-8");
      writeFileSync(
        guide,
        current.replace("\n## Skills\n", "\n```markdown\n## Skills\n```\n"),
      );

      const { stdout } = run();

      expect(stdout).toMatch(/Appended to CLAWBOX\.md:.*Skills/);
      // The real one arrives; the quoted one is left where it was.
      expect(readFileSync(guide, "utf-8").match(/^## Skills *$/gm)).toHaveLength(2);
    });

    it("pairs an indented closing fence instead of swallowing the sections after it", () => {
      // CommonMark lets a closing fence be indented up to three spaces, and it
      // renders correctly on GitHub — so it is invisible in review. Matched at
      // column 0 only, the closer goes unseen, the NEXT opener pairs with the
      // previous opener, and everything between two examples is treated as
      // fenced. The headings in that region are then enumerated by nothing and
      // delivered to no box, with exit 0 and nothing on stderr: this card's own
      // defect, on the source side, arriving through the rule written to
      // prevent it.
      const odd = path.join(dir, "indented-fence-template.md");
      writeFileSync(
        odd,
        [
          "# Guide", "",
          "## First", "", "Body.", "",
          "```text", "example one", "  ```", "",
          "## Second", "", "Body two.", "",
          "```text", "example two", "  ```", "",
          "## Third", "", "Body three.", "",
        ].join("\n"),
      );
      writeFileSync(guide, "# Guide\n");

      const { stdout, stderr } = run(odd);

      expect(stdout).toMatch(/Appended to CLAWBOX\.md:.*First.*Second.*Third/);
      expect(stderr).not.toMatch(/WARNING/);
      // As three SECTIONS, each behind its own separator — not three heading
      // lines. Counting headings alone passes on the pre-fix block: it delivers
      // "First, Third", and `## Second` still turns up in the file because
      // `## First`'s extraction over-ran to the next heading it could see and
      // dragged it along. The separator is what says it arrived as itself.
      for (const heading of ["First", "Second", "Third"]) {
        expect(readFileSync(guide, "utf-8")).toContain(`\n---\n\n## ${heading}\n`);
      }
    });

    it("delivers the section below an example closed by an info-string delimiter", () => {
      // CommonMark's third closer rule: a CLOSING fence may not carry an info
      // string, so "```md" inside a "```text" example is content, not the end
      // of it. Without the rule the opener pairs with that quoted line, the
      // pairing still comes out even — so nothing warns — and the heading below
      // is enumerated by nothing. Measured on this fixture before the rule:
      //
      //   Appended to CLAWBOX.md: First          ← exit 0, nothing on stderr
      //
      // `## Real Heading` reaching no box, silently, which is this card's own
      // defect arriving through the fence rule written to prevent it. The rule
      // is applied to the TEMPLATE only — on the owner's own files the lenient
      // reading is the one that cannot re-append a section on every boot, which
      // the stray-fence case below pins.
      const info = path.join(dir, "info-closer-template.md");
      writeFileSync(
        info,
        [
          "# Guide", "",
          "## First", "", "Body one.", "",
          "```text", "example", "```md", "still inside the example", "```", "",
          "## Real Heading", "", "Body two.", "",
          "```py", "code", "```js", "still inside the example", "```", "",
        ].join("\n"),
      );
      writeFileSync(guide, "# Guide\n");

      const { stdout, stderr } = run(info);

      expect(stdout).toMatch(/Appended to CLAWBOX\.md: First, Real Heading$/m);
      expect(stderr).not.toMatch(/WARNING/);
      expect(readFileSync(guide, "utf-8")).toContain("\n---\n\n## Real Heading\n");
      // …and the example it sits below arrived whole, rather than cut where the
      // mis-paired closer put a separator.
      expect(readFileSync(guide, "utf-8")).toContain(
        "```text\nexample\n```md\nstill inside the example\n```\n",
      );
    });

    it("refuses to top up from a template whose fences do not balance", () => {
      // A template we cannot parse must not be merged from: every `## ` line
      // quoted inside its examples would be enumerated as a section and
      // extracted from inside the fence to the next such line, so the real
      // section above it is truncated AND a phantom one is appended — to every
      // box, permanently. Refusing is the same call the "no headings at all"
      // arm makes about the same kind of half-deployed file.
      const broken = path.join(dir, "unbalanced-template.md");
      writeFileSync(
        broken,
        ["# Guide", "", "## First", "", "```text", "## Not a heading", "", "## Second", "", "Body.", ""].join("\n"),
      );
      writeFileSync(guide, "# Guide\n");

      const { stdout, stderr } = run(broken);

      expect(stdout).not.toMatch(/Appended/);
      expect(stderr).toMatch(/fences in .* do not balance/);
      expect(readFileSync(guide, "utf-8")).toBe("# Guide\n");
    });

    it("says so when the guide's own fences do not balance", () => {
      // Read as prose, which on the DESTINATION means a heading quoted inside
      // one counts as present and that section is withheld — silently, with no
      // other guard that would catch it. The operator gets the sentence.
      const current = readFileSync(TEMPLATE, "utf-8");
      const cut = current.indexOf("\n## Coding agent");
      writeFileSync(guide, `${current.slice(0, cut)}\n\n\`\`\`\n`);

      const { stderr } = run();

      expect(stderr).toMatch(/fences in .*CLAWBOX\.md do not balance/);
      expect(stderr).toMatch(/read as present and its section withheld/);
    });

    it("says so when CLAWBOX.md is a directory, instead of seeding into it", () => {
      // `-f` alone answers "seed it" about a directory and `install SRC DIR`
      // copies INTO it: a "Seeded CLAWBOX.md" success line on every boot,
      // forever, with no guide on the box at all.
      mkdirSync(guide, { recursive: true });

      const first = run();
      const second = run();

      expect(first.stdout).not.toMatch(/Seeded|Appended/);
      expect(second.stdout).not.toMatch(/Seeded|Appended/);
      expect(first.stderr).toMatch(/exists and is not a regular file/);
      expect(readdirSync(guide)).toEqual([]);
    });

    it("does not top a guide up again and again below a stray fence", () => {
      // A guide whose ``` lines do not balance — ordinary damage in a file the
      // owner and the agent both edit. Track the fences anyway and everything
      // after the stray delimiter is judged fenced, so the sections are
      // "missing", the copies appended land after it too, and the guide grows
      // by them on every boot. That is this block's own defect, arriving
      // through the fence rule. Second boot appends nothing: that is the whole
      // assertion.
      const current = readFileSync(TEMPLATE, "utf-8");
      const cut = current.indexOf("\n## Coding agent");
      expect(cut).toBeGreaterThan(0);
      writeFileSync(guide, `${current.slice(0, cut)}\n\n\`\`\`\n`);

      const first = run();
      const second = run();

      expect(first.stdout).toMatch(/Appended to CLAWBOX\.md:.*Coding agent/);
      expect(second.stdout).not.toMatch(/Appended/);
      expect(readFileSync(guide, "utf-8").match(/^## Coding agent/gm)).toHaveLength(1);
    });

    it("does not add a second copy of a section whose heading has trailing whitespace", () => {
      // What a markdown hard line break, a prettier pass or a hand edit leaves.
      // The old substring match tolerated it; a whole-line match must normalise
      // what it now compares, or the box gains a permanent duplicate.
      const current = readFileSync(TEMPLATE, "utf-8");
      writeFileSync(guide, current.replace("\n## Skills\n", "\n## Skills \n"));

      const { stdout } = run();

      expect(stdout).not.toMatch(/Appended/);
      // End-anchored: `/^## Skills */gm` also matches the prefix of
      // `## Skills and other things`, which is the very heading this case is
      // about.
      expect(readFileSync(guide, "utf-8").match(/^## Skills *$/gm)).toHaveLength(1);
    });
  });

});

/**
 * The rule has to reach the model, not just the disk.
 *
 * OpenClaw's workspace file map injects AGENTS.md at the start of every session
 * ("operating instructions ... good place for rules"); CLAWBOX.md is not in that
 * set and is read only if the agent opens it. So the prohibition itself is
 * written into AGENTS.md, under a marker of its own — NOT the "CLAWBOX.md"
 * pointer marker, which is already present on every box in the field and
 * therefore can never deliver anything again.
 */
describe("gateway-pre-start puts the rule where the harness loads it", () => {
  const RULE = "## System actions on this ClawBox";
  let agents: string;

  beforeEach(() => {
    agents = path.join(workspace, "AGENTS.md");
    writeFileSync(guide, readFileSync(TEMPLATE, "utf-8"));
  });

  it("appends the rule to an AGENTS.md that already carries the old pointer", () => {
    // The field-box shape, measured: the pointer sentence is there, so the
    // pointer's own guard is satisfied and only a separate marker can deliver.
    const existing = "# AGENTS\n\nBe helpful.\n\n## ClawBox integration\n\nSee `CLAWBOX.md` for device-specific conventions: where user-installed skills live.\n";
    writeFileSync(agents, existing);

    const { stdout } = run();

    expect(stdout).toContain("Appended the system-actions rule to AGENTS.md");
    const after = readFileSync(agents, "utf-8");
    expect(after.startsWith(existing)).toBe(true);
    expect(after).toContain(RULE);
    expect(after).toContain("operator_approval");
    expect(after).toContain("system_power");
    // The gateway restart and the device restart must not be conflated: one is
    // refused, the other is the agent's own tool.
    expect(after).toMatch(/gateway is not yours|not yours to do/i);

    // THIS text is the copy that reaches the model — AGENTS.md is what the
    // harness injects; CLAWBOX.md is read only if the agent opens it. So the
    // screens it names are pinned here as hard as they are in the guide's own
    // test, and for a stronger reason. Without these, the rule could be
    // regressed back to the pages' old names with the whole suite still green.
    expect(after).toMatch(/Settings -> AI, Voice or Chat apps and email/);
    expect(after).not.toMatch(/Settings -> Providers/);
    expect(after).toMatch(/power menu in the desktop tray/);
    expect(after).toMatch(/or Settings -> Restart and reset/);
  });

  it("appends the rule once, however many times the gateway starts", () => {
    writeFileSync(agents, "# AGENTS\n");

    run();
    const afterFirst = readFileSync(agents, "utf-8");
    const second = run();

    expect(second.stdout).not.toContain("Appended the system-actions rule");
    expect(readFileSync(agents, "utf-8")).toBe(afterFirst);
    expect(afterFirst.split(RULE)).toHaveLength(2);
  });

  it("writes no AGENTS.md of its own when the workspace has none", () => {
    // Creating one would fight whatever the harness does on a fresh workspace.
    const { stdout } = run();

    expect(stdout).not.toContain("AGENTS.md");
    expect(() => readFileSync(agents, "utf-8")).toThrow();
  });

  it("names system actions in the pointer it appends to a fresh AGENTS.md", () => {
    writeFileSync(agents, "# AGENTS\n");

    run();

    const after = readFileSync(agents, "utf-8");
    // Both halves land: the pointer for the long form, the rule for the model.
    expect(after).toContain("CLAWBOX.md");
    expect(after).toMatch(/system actions are the owner/i);
    expect(after).toContain(RULE);
  });

  it("still lands the rule when the guide template is missing entirely", () => {
    // The rule needs no template — it is a printf in the script — and it is the
    // copy the harness injects. Gating it on the template (the block used to be
    // wrapped in `[ -f "$CLAWBOX_GUIDE_SRC" ]`) meant a half-finished update or a
    // renamed template withheld the deliverable with exit 0 and no output at all.
    writeFileSync(agents, "# AGENTS\n");
    const root = mkdtempSync(path.join(dir, "empty-root-"));
    mkdirSync(path.join(root, "config"), { recursive: true });
    const script = `set -euo pipefail\nCLAWBOX_ROOT=${JSON.stringify(root)}\nCLAWBOX_WORKSPACE=${JSON.stringify(workspace)}\n${seedingBlock()}`;
    const res = spawnSync("bash", ["-c", script], { encoding: "utf-8" });

    expect(res.status).toBe(0);
    // The missing template is reported rather than passed over in silence...
    expect(res.stderr).toContain("could not read");
    // ...and the rule still reaches the file the harness loads.
    expect(readFileSync(agents, "utf-8")).toContain(RULE);
  });

  it("appends the pointer even when the rule already put the literal CLAWBOX.md in the file", () => {
    // The rule's own body ends "`CLAWBOX.md` has the long form", so a pointer
    // guarded on that bare literal is satisfied by the rule text. Both blocks
    // land today only because the pointer happens to be written first in the
    // script: any reorder, or moving the rule into a helper that runs earlier,
    // silently costs a fresh box its `## ClawBox integration` pointer forever —
    // both markers "satisfied", no warning, suite still green. The guard is on
    // the pointer's own heading instead, which nothing else writes.
    const ruleAlreadyThere = `# AGENTS\n\nBe helpful.\n\n${RULE}\n\nNever queue an \`operator_approval\` proposal. \`CLAWBOX.md\` has the long form.\n`;
    writeFileSync(agents, ruleAlreadyThere);

    const { stdout } = run();

    expect(stdout).toContain("Appended CLAWBOX.md reference to AGENTS.md");
    const after = readFileSync(agents, "utf-8");
    expect(after.startsWith(ruleAlreadyThere)).toBe(true);
    expect(after).toContain("## ClawBox integration");
    // ...and the rule itself is not appended a second time.
    expect(after.split(RULE)).toHaveLength(2);
  });

  it("leaves no fragment in AGENTS.md when an append stops part way", () => {
    // The same shape as the guide top-up, in the file the harness actually
    // injects: a half-written rule keeps its heading, so the rule the model
    // reads is a sentence that stops mid-word and no later boot repairs it.
    // Padded past a 1024-byte boundary on purpose: the cap can only be set in
    // whole blocks, so a short file would let the whole rule fit inside the
    // first block and the write would simply succeed, testing nothing.
    const existing = padToJustUnderABlock(
      "# AGENTS\n\nBe helpful.\n\n## ClawBox integration\n\nSee `CLAWBOX.md`.\n",
    );
    writeFileSync(agents, existing);

    const res = runCapped(Buffer.byteLength(existing) + 64);

    expect(res.status).toBe(0);
    // Proof the append really did stop part way — without this the case
    // degenerates into "the write succeeded" the day the rule text shrinks.
    expect(res.stderr).toContain("could not append the system-actions rule");
    expect(readFileSync(agents, "utf-8")).toBe(existing);

    const second = run();
    expect(second.stdout).toContain("Appended the system-actions rule to AGENTS.md");
    const after = readFileSync(agents, "utf-8");
    expect(after).toContain(RULE);
    expect(after).toContain("operator_approval");
    expect(after.split(RULE)).toHaveLength(2);
  });

  it.skipIf(process.getuid?.() === 0)("does not grow an AGENTS.md it cannot read", () => {
    // The same exit-2 conflation the CLAWBOX.md loop guards against, and worse
    // here: mode 0200 denies the READ while permitting the WRITE, so `grep`
    // answered "marker absent", both appends succeeded, and the file grew by
    // ~1 KB on every boot — each one reported on stdout as a success. AGENTS.md
    // is what the harness injects into every session, under a bootstrap
    // character budget.
    const existing = "# AGENTS\n\nBe helpful.\n";
    writeFileSync(agents, existing);
    chmodSync(agents, 0o200);
    let first: { status: number | null; stdout: string; stderr: string };
    let second: { status: number | null; stdout: string; stderr: string };
    try {
      first = runRaw();
      second = runRaw();
    } finally {
      chmodSync(agents, 0o644);
    }

    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(first.stdout).not.toMatch(/Appended/);
    expect(second.stdout).not.toMatch(/Appended/);
    expect(first.stderr).toMatch(/could not read .*AGENTS\.md/);
    expect(readFileSync(agents, "utf-8")).toBe(existing);
  });

  it("says so when AGENTS.md is not a regular file, instead of skipping it in silence", () => {
    // `-f` alone reads a DIRECTORY in AGENTS.md's place as "there is no
    // AGENTS.md", so both blocks were skipped with exit 0 and no output at all,
    // boot after boot, and the pointer and the rule never reached the file the
    // harness injects into every session. The CLAWBOX.md sibling was made loud
    // about the same shape; this is that guard's other half.
    mkdirSync(agents, { recursive: true });

    const first = run();
    const second = run();

    expect(first.stdout).not.toMatch(/Appended/);
    expect(second.stdout).not.toMatch(/Appended/);
    expect(first.stderr).toMatch(/AGENTS\.md exists and is not a regular file/);
    // Nothing was written INTO the directory either.
    expect(readdirSync(agents)).toEqual([]);
  });

  it("says so when AGENTS.md's own fences do not balance", () => {
    // Read as prose, a marker quoted inside a fence counts as present and its
    // block is withheld — for good, on the one file the harness loads every
    // session. Nothing else here would catch it, so the operator gets the
    // sentence rather than silence. The block is still delivered, because the
    // markers are genuinely absent from this file.
    writeFileSync(agents, "# AGENTS\n\nBe helpful.\n\n```\n");

    const { stderr } = run();

    expect(stderr).toMatch(/fences in .*AGENTS\.md do not balance/);
    expect(stderr).toMatch(/read as present and its block withheld/);
  });

  it("does not re-append to a CRLF AGENTS.md on every boot", () => {
    // A whole-line match that is byte-exact misses `## ClawBox integration\r`,
    // so a CRLF file was appended to on EVERY boot and grew without bound —
    // the failure whole-line matching was introduced to prevent, not cause.
    const existing = "# AGENTS\r\n\r\n## ClawBox integration\r\n\r\nSee `CLAWBOX.md`.\r\n"
      + "## System actions on this ClawBox\r\n\r\nMine.\r\n"
      + "## OpenClaw updates on this ClawBox\r\n\r\nMine.\r\n"
      + "## Voice notes on this ClawBox\r\n\r\nMine too.\r\n"
      + "## Thinking level on this ClawBox\r\n\r\nMine as well.\r\n"
      + "## Questions for the owner on this ClawBox\r\n\r\nMine as well.\r\n"
      + "## Apps on this ClawBox\r\n\r\nMine as well.\r\n"
      + "## App styles on this ClawBox\r\n\r\nMine as well.\r\n"
      + "## 3D models on this ClawBox\r\n\r\nMine as well.\r\n"
      + "## The crab on this ClawBox\r\n\r\nMine as well.\r\n";
    writeFileSync(agents, existing);

    const { stdout } = run();

    expect(stdout).not.toMatch(/Appended/);
    expect(readFileSync(agents, "utf-8")).toBe(existing);
  });

  it("does not grow an AGENTS.md whose marker check could not run", () => {
    // The helper answers 0 present / 1 absent / 2 could not be read, and `!`
    // collapses that to two: everything non-zero becomes "absent" and the block
    // appends. `-r` closes only the measured mode-0200 door — an EIO on a
    // failing eMMC, or `awk` missing from a stripped rootfs, walks straight
    // past it and adds ~1 KB per boot to the file the harness injects into
    // every session, each one printed as a success.
    const existing = "# AGENTS\n\nBe helpful.\n";
    writeFileSync(agents, existing);

    const first = runRaw(TEMPLATE, { prelude: ["awk() { return 2; }"] });
    const second = runRaw(TEMPLATE, { prelude: ["awk() { return 2; }"] });

    // Boot safety first: this runs as ExecStartPre with no leading `-`.
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(first.stdout).not.toMatch(/Appended/);
    expect(second.stdout).not.toMatch(/Appended/);
    expect(first.stderr).toMatch(/could not read .*AGENTS\.md while looking for/);
    // ONE line, not one per marker. Both calls ask about the same file for the
    // same reason, and a duplicate reads as two faults to an operator triaging
    // a failing eMMC by its journal. The old per-marker blocks had this
    // property and hoisting them into a shared wrapper dropped it.
    expect(first.stderr.match(/could not read .*AGENTS\.md while looking for/g)).toHaveLength(1);
    expect(readFileSync(agents, "utf-8")).toBe(existing);
  });

  it("does not take a marker quoted inside a fence as the marker", () => {
    // The destination-side fence rule, on the file the harness injects into
    // every session. An AGENTS.md that quotes the pointer inside a ``` block —
    // the agent showing the owner what ClawBox writes — is not carrying it, and
    // reading the quote as the marker withholds the pointer for good.
    writeFileSync(
      agents,
      "# AGENTS\n\n```markdown\n## ClawBox integration\n```\n\n"
        + "## System actions on this ClawBox\n\nMine.\n",
    );

    const first = run();
    const second = run();

    expect(first.stdout).toContain("Appended CLAWBOX.md reference to AGENTS.md");
    expect(first.stdout).not.toContain("Appended the system-actions rule");
    // Once, and only once however many times the gateway starts: the quoted one
    // stays where it was and the real one is found on the next boot.
    expect(second.stdout).not.toMatch(/Appended/);
    expect(readFileSync(agents, "utf-8").match(/^## ClawBox integration$/gm)).toHaveLength(2);
  });

  it("does not take a longer heading of the owner's as its own marker", () => {
    // Whole-line, not substring: an AGENTS.md that says "## ClawBox integration
    // notes" is not carrying ClawBox's pointer, and a substring guard would
    // withhold it forever.
    const existing = "# AGENTS\n\n## ClawBox integration notes\n\nMine.\n";
    writeFileSync(agents, existing);

    const { stdout } = run();

    expect(stdout).toContain("Appended CLAWBOX.md reference to AGENTS.md");
    const after = readFileSync(agents, "utf-8");
    expect(after.startsWith(existing)).toBe(true);
    expect(after.match(/^## ClawBox integration$/gm)).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("does not stop the gateway when AGENTS.md cannot be written", () => {
    writeFileSync(agents, "# AGENTS\n");
    chmodSync(agents, 0o444);

    // `run` throws on a non-zero exit, so reaching the assertion is the proof.
    const { stderr } = run();

    expect(stderr).toContain("could not append the system-actions rule");
    expect(stderr).not.toContain("could not roll");
    expect(readFileSync(agents, "utf-8")).toBe("# AGENTS\n");
  });
});

/**
 * What the agent says when a channel voice note could not be transcribed.
 *
 * When every engine fails, the core hands the turn on with a marker in place of
 * a transcript and has no setting for the reply. Left to itself the model
 * answered a Telegram voice note on a real box with "can't recognise audio,
 * send text" — while Whisper was one install away. The rule lives in AGENTS.md
 * for the reason the system-actions rule does: it is the file the harness
 * injects into every session.
 */
describe("gateway-pre-start tells the agent how speech-to-text is turned on", () => {
  const VOICE_RULE = "## Voice notes on this ClawBox";
  let agents: string;

  beforeEach(() => {
    agents = path.join(workspace, "AGENTS.md");
    writeFileSync(guide, readFileSync(TEMPLATE, "utf-8"));
  });

  it("appends the voice-notes rule to an AGENTS.md that already carries the other two", () => {
    // The field-box shape after this change ships: pointer and system-actions
    // rule both present, so only the rule's own marker can deliver it.
    const existing = "# AGENTS\n\n## ClawBox integration\n\nSee `CLAWBOX.md`.\n\n"
      + "## System actions on this ClawBox\n\nMine.\n";
    writeFileSync(agents, existing);

    const { stdout } = run();

    expect(stdout).toContain("Appended the voice-notes rule to AGENTS.md");
    expect(stdout).not.toContain("Appended the system-actions rule");
    const after = readFileSync(agents, "utf-8");
    expect(after.startsWith(existing)).toBe(true);
    expect(after).toContain(VOICE_RULE);
    // Says that speech-to-text is not available, rather than only "send text"...
    expect(after).toMatch(/speech-to-text is not available/);
    expect(after).toMatch(/Do not just ask for text/);
    // ...and names both ways to turn it on, in the words Settings uses.
    expect(after).toMatch(/Settings -> AI -> AI on this box -> Whisper -> Install/);
    expect(after).toMatch(/ClawBox AI under Settings -> AI/);
  });

  it("appends it once, however many times the gateway starts", () => {
    writeFileSync(agents, "# AGENTS\n");

    run();
    const afterFirst = readFileSync(agents, "utf-8");
    const second = run();

    expect(second.stdout).not.toContain("Appended the voice-notes rule");
    expect(readFileSync(agents, "utf-8")).toBe(afterFirst);
    expect(afterFirst.split(VOICE_RULE)).toHaveLength(2);
  });

  it("leaves an owner's own voice-notes section alone", () => {
    const existing = "# AGENTS\n\n## ClawBox integration\n\nSee `CLAWBOX.md`.\n\n"
      + "## System actions on this ClawBox\n\nMine.\n\n"
      + "## OpenClaw updates on this ClawBox\n\nMine.\n\n"
      + `${VOICE_RULE}\n\nAnswer voice notes in Bulgarian.\n\n`
      + "## Thinking level on this ClawBox\n\nMine.\n\n"
      + "## Questions for the owner on this ClawBox\n\nMine.\n\n"
      + "## Apps on this ClawBox\n\nMine.\n\n"
      + "## App styles on this ClawBox\n\nMine.\n\n"
      + "## 3D models on this ClawBox\n\nMine.\n\n"
      + "## The crab on this ClawBox\n\nMine.\n";
    writeFileSync(agents, existing);

    const { stdout } = run();

    expect(stdout).not.toMatch(/Appended/);
    expect(readFileSync(agents, "utf-8")).toBe(existing);
  });
});

/**
 * What the agent says when asked how hard it is thinking.
 *
 * OpenClaw's system prompt carries `Reasoning=<level>` in its Runtime section,
 * and that is reasoning VISIBILITY (`/reasoning on|off|stream`, off by default),
 * not the thinking level, which the prompt never states. Asked what reasoning
 * it used, the agent read that line and told an owner whose effort pill said
 * High that reasoning was off, and to use `/reasoning`. The level is on the
 * card of OpenClaw's own `session_status` tool; the rule sends the agent there.
 */
describe("gateway-pre-start tells the agent where its thinking level is", () => {
  const THINKING_RULE = "## Thinking level on this ClawBox";
  let agents: string;

  beforeEach(() => {
    agents = path.join(workspace, "AGENTS.md");
    writeFileSync(guide, readFileSync(TEMPLATE, "utf-8"));
  });

  it("appends the thinking-level rule to an AGENTS.md that already carries the other three", () => {
    const existing = "# AGENTS\n\n## ClawBox integration\n\nSee `CLAWBOX.md`.\n\n"
      + "## System actions on this ClawBox\n\nMine.\n\n"
      + "## Voice notes on this ClawBox\n\nMine too.\n";
    writeFileSync(agents, existing);

    const { stdout } = run();

    expect(stdout).toContain("Appended the thinking-level rule to AGENTS.md");
    expect(stdout).not.toContain("Appended the voice-notes rule");
    const after = readFileSync(agents, "utf-8");
    expect(after.startsWith(existing)).toBe(true);
    expect(after.match(/^## Thinking level on this ClawBox$/gm)).toHaveLength(1);
    const rule = after.slice(existing.length);
    // The prompt line it must not read as its level, and what that line is.
    expect(rule).toMatch(/Reasoning=/);
    expect(rule).toMatch(/visibility/i);
    expect(rule).toMatch(/says nothing about whether or how hard you think/i);
    // Where the level is, and how to ask without changing the chat's model.
    expect(rule).toMatch(/session_status/);
    expect(rule).toMatch(/sessionKey: "current"/);
    expect(rule).toMatch(/no `model`/);
    // No guessing when the card cannot be read.
    expect(rule).toMatch(/never name a level you did not read/i);
    // The owner's own control, and never a typed level the picker would not show.
    expect(rule).toMatch(/effort pill/i);
    expect(rule).not.toMatch(/\/think [a-z]/);
  });

  it("appends it once, however many times the gateway starts", () => {
    writeFileSync(agents, "# AGENTS\n");

    run();
    const afterFirst = readFileSync(agents, "utf-8");
    const second = run();

    expect(second.stdout).not.toContain("Appended the thinking-level rule");
    expect(readFileSync(agents, "utf-8")).toBe(afterFirst);
    expect(afterFirst.split(THINKING_RULE)).toHaveLength(2);
  });

  it("leaves an owner's own thinking-level section alone", () => {
    const existing = "# AGENTS\n\n## ClawBox integration\n\nSee `CLAWBOX.md`.\n\n"
      + "## System actions on this ClawBox\n\nMine.\n\n"
      + "## OpenClaw updates on this ClawBox\n\nMine.\n\n"
      + "## Voice notes on this ClawBox\n\nMine too.\n\n"
      + `${THINKING_RULE}\n\nAlways think at High.\n\n`
      + "## Questions for the owner on this ClawBox\n\nMine.\n\n"
      + "## Apps on this ClawBox\n\nMine.\n\n"
      + "## App styles on this ClawBox\n\nMine.\n\n"
      + "## 3D models on this ClawBox\n\nMine.\n\n"
      + "## The crab on this ClawBox\n\nMine.\n";
    writeFileSync(agents, existing);

    const { stdout } = run();

    expect(stdout).not.toMatch(/Appended/);
    expect(readFileSync(agents, "utf-8")).toBe(existing);
  });
});

/**
 * The owner's decisions go on the question card (TASK-2937).
 *
 * The ClawBox chat renders OpenClaw's `ask_user` as a card, but nothing told
 * the agent to use it, so it asked in prose. The rule sends real choices to
 * the card, and keeps the card rare.
 */
describe("gateway-pre-start tells the agent to ask the owner's decisions on the question card", () => {
  const QUESTIONS_RULE = "## Questions for the owner on this ClawBox";
  let agents: string;

  beforeEach(() => {
    agents = path.join(workspace, "AGENTS.md");
    writeFileSync(guide, readFileSync(TEMPLATE, "utf-8"));
  });

  it("appends the owner-questions rule to an AGENTS.md that already carries the other sections", () => {
    const existing = "# AGENTS\n\n## ClawBox integration\n\nSee `CLAWBOX.md`.\n\n"
      + "## System actions on this ClawBox\n\nMine.\n\n"
      + "## OpenClaw updates on this ClawBox\n\nMine.\n\n"
      + "## Voice notes on this ClawBox\n\nMine.\n\n"
      + "## Thinking level on this ClawBox\n\nMine.\n";
    writeFileSync(agents, existing);

    const { stdout } = run();

    expect(stdout).toContain("Appended the owner-questions rule to AGENTS.md");
    expect(stdout).not.toContain("Appended the thinking-level rule");
    const after = readFileSync(agents, "utf-8");
    expect(after.startsWith(existing)).toBe(true);
    const rule = after.slice(existing.length);
    expect(rule.match(/^## Questions for the owner on this ClawBox$/gm)).toHaveLength(1);
    // The card, and its shape.
    expect(rule).toMatch(/call `ask_user` \(find it with `tool_search` if it is not among your tools\) instead of asking in prose/);
    expect(rule).toMatch(/ONE call with 1-3 short questions/);
    expect(rule).toMatch(/2-4 options/);
    expect(rule).toMatch(/" \(Recommended\)"/);
    expect(rule).toMatch(/one-line description/);
    // Sparingly.
    expect(rule).toMatch(/Never ask what you can find out or decide yourself/);
    expect(rule).toMatch(/never two cards in a row/);
    expect(rule).toMatch(/plain question or task gets a plain answer/);
    // A deferred tool is found first; only a box without it asks in prose.
    expect(rule).toMatch(/Only if `tool_search` cannot find `ask_user` either, ask in one short message/);
  });

  it("appends it once, however many times the gateway starts", () => {
    writeFileSync(agents, "# AGENTS\n");

    run();
    const afterFirst = readFileSync(agents, "utf-8");
    const second = run();

    expect(second.stdout).not.toContain("Appended the owner-questions rule");
    expect(readFileSync(agents, "utf-8")).toBe(afterFirst);
    expect(afterFirst.split(QUESTIONS_RULE)).toHaveLength(2);
  });
});

/**
 * AGENTS.md on a box that ran 4.5.0: the apps section as that release shipped
 * it (TASK-3423), with no word about app styles. Frozen here on purpose — it is
 * what is on the boxes, whatever the rule file says today.
 */
const AGENTS_WITH_SHIPPED_APPS_RULE = "# AGENTS\n\n## Apps on this ClawBox\n\nWhen the owner asks you to create, make or build an app, a tool, a dashboard or a page, build it with a ClawBox tool (find it with `tool_search` if it is not among your tools), never as a script folder in your workspace. One page that needs no build goes to `webapp_create`, which puts it on the desktop: then say its name and that it is on the desktop. Anything bigger (several files, a server, a schedule, a build or tests) goes to `coding_agent_run`: say it is running, then relay its result.\n\nIf `tool_search` cannot find `coding_agent_run`, the Coding Agent is switched off or has no provider ready: tell the owner to turn it on in the Coding Agent app on the desktop, and hand over no script in your workspace as the app. A request for a script, a command or a function is still answered in the chat, and a question starts nothing.\n";

describe("gateway-pre-start sends app requests to webapp_create or coding_agent_run (TASK-3423)", () => {
  const APPS_RULE = "## Apps on this ClawBox";
  let agents: string;

  beforeEach(() => {
    agents = path.join(workspace, "AGENTS.md");
    writeFileSync(guide, readFileSync(TEMPLATE, "utf-8"));
  });

  it("appends the rule from config/clawbox-apps-rule.json, once, however many times the gateway starts", () => {
    writeFileSync(agents, "# AGENTS\n");

    const first = run();
    const afterFirst = readFileSync(agents, "utf-8");
    const second = run();

    expect(first.stdout).toContain("Appended the apps rule to AGENTS.md");
    expect(second.stdout).not.toContain("Appended the apps rule");
    expect(readFileSync(agents, "utf-8")).toBe(afterFirst);
    expect(afterFirst.split(APPS_RULE)).toHaveLength(2);
    expect(afterFirst).toMatch(/One page that needs no build goes to `webapp_create`/);
    expect(afterFirst).toMatch(/goes to `coding_agent_run`/);
    expect(afterFirst).toMatch(/turn it on in the Coding Agent app on the desktop/);
    // Every app in one of the ClawBox app styles, the owner's named one first (TASK-3482).
    expect(afterFirst).toMatch(/Every app uses one of the 20 ClawBox app styles .*the style the owner names wins/);
    expect(afterFirst.split("## App styles on this ClawBox")).toHaveLength(2);
  });

  it("gives a box whose AGENTS.md already has the apps section the styles rule, once, and leaves that section as it is (TASK-3482)", () => {
    writeFileSync(agents, AGENTS_WITH_SHIPPED_APPS_RULE);

    const first = run();
    const afterFirst = readFileSync(agents, "utf-8");
    run();

    expect(first.stdout).toContain("Appended the app-styles rule to AGENTS.md");
    expect(afterFirst.startsWith(AGENTS_WITH_SHIPPED_APPS_RULE)).toBe(true);
    expect(afterFirst.split("Every app uses one of the 20 ClawBox app styles")).toHaveLength(2);
    expect(afterFirst.split(APPS_RULE)).toHaveLength(2);
    expect(readFileSync(agents, "utf-8")).toBe(afterFirst);
    // The heartbeat's copy does the same to the same file.
    expect(withClawboxAgentsSections(AGENTS_WITH_SHIPPED_APPS_RULE)).toBe(afterFirst);
  });

  it("starts the gateway without the rule, and says so, when its file is missing or unreadable", () => {
    for (const appsRule of ["", "{ not json"]) {
      writeFileSync(agents, "# AGENTS\n");

      const { stdout, stderr } = run(TEMPLATE, { appsRule });

      expect(stderr).toMatch(/could not read .*clawbox-apps-rule\.json; the apps rule is not in AGENTS\.md/);
      expect(readFileSync(agents, "utf-8")).not.toContain(APPS_RULE);
      // The sections before it still land.
      expect(stdout).toContain("Appended the owner-questions rule to AGENTS.md");
    }
  });
});

/**
 * The heartbeat appends what this block appends, byte for byte.
 *
 * OpenClaw creates AGENTS.md on the agent's first run, after this block's last
 * run on a fresh box, so the five-minute heartbeat appends the same sections
 * through the gateway (src/lib/clawbox-agents-sections.ts). Two writers that
 * disagreed about the bytes, the order or what counts as "already there" would
 * give a box a second copy of a rule, every tick or every boot. So both run on
 * the same files here, and a section added to one copy only fails this.
 */
describe("the heartbeat's copy of the AGENTS.md sections", () => {
  let agents: string;

  beforeEach(() => {
    agents = path.join(workspace, "AGENTS.md");
    writeFileSync(guide, readFileSync(TEMPLATE, "utf-8"));
  });

  /** What the shipped block leaves in an AGENTS.md that held `text`. */
  function preStart(text: string): string {
    writeFileSync(agents, text);
    run();
    return readFileSync(agents, "utf-8");
  }

  const FIXTURES: Record<string, string> = {
    "OpenClaw's template with no ClawBox section": "# AGENTS.md - Your Workspace\n\nThis folder is home.\n\n"
      + "## Red Lines\n\n- Don't exfiltrate private data.\n\n## Related\n\n- Default AGENTS.md\n",
    "an empty file": "",
    "no trailing newline": "# AGENTS\n\nBe helpful.",
    "CRLF, with some headings already there": "# AGENTS\r\n\r\n## ClawBox integration\r\n\r\nSee `CLAWBOX.md`.\r\n",
    "a heading quoted inside a balanced fence": "# AGENTS\n\n```markdown\n## ClawBox integration\n```\n",
    "an unbalanced fence, read as prose": "# AGENTS\n\n```\n## System actions on this ClawBox\n",
    "``` and ~~~ mixed, with longer closers": "# AGENTS\n\n~~~\n```\n## ClawBox integration\n~~~~\n\n"
      + "````text\n## Voice notes on this ClawBox\n`````\n",
    "a closer carrying an info string": "# AGENTS\n\n```\n## ClawBox integration\n```text\n",
    "a shorter closer, which closes nothing": "# AGENTS\n\n````\n## ClawBox integration\n```\n",
    "a fence indented four spaces, which is not one": "# AGENTS\n\n    ```\n## ClawBox integration\n    ```\n",
    "a fence indented three spaces": "# AGENTS\n\n   ```\n## ClawBox integration\n   ```\n",
    "near-miss headings": "# AGENTS\n\n### ClawBox integration\n\n## ClawBox integration notes\n\n"
      + " ## System actions on this ClawBox\n",
    "headings with a trailing space or tab": "# AGENTS\n\n## ClawBox integration \n\n"
      + "## System actions on this ClawBox\t\n",
    "a heading with a trailing no-break space or form feed": "# AGENTS\n\n## ClawBox integration\u00a0\n\n"
      + "## System actions on this ClawBox\f\n",
    "an owner's own body under one heading": "# AGENTS\n\n## Voice notes on this ClawBox\n\n"
      + "Answer voice notes in Bulgarian.\n",
    "a box that ran 4.5.0: the apps section without the styles rule": AGENTS_WITH_SHIPPED_APPS_RULE,
  };

  for (const [name, text] of Object.entries(FIXTURES)) {
    it(`appends the same bytes: ${name}`, () => {
      const expected = preStart(text);
      expect(withClawboxAgentsSections(text)).toBe(expected);
      // And neither side appends again to what it produced.
      expect(withClawboxAgentsSections(expected)).toBe(expected);
    });
  }

  it("lists the same sections, in the same order, with the same journal lines", () => {
    // Read off what the block DOES, not off its source: a section added to the
    // script and not to the list shows up here.
    agents = path.join(workspace, "AGENTS.md");
    writeFileSync(agents, "# AGENTS\n");
    const { stdout } = run();
    const added = readFileSync(agents, "utf-8").slice("# AGENTS\n".length);

    expect(added.split("\n").filter((line) => line.startsWith("## "))).toEqual(
      CLAWBOX_AGENTS_SECTIONS.map((s) => s.heading),
    );
    const journal = stdout.split("\n").map((line) => line.trim()).filter((line) => line.endsWith("to AGENTS.md"));
    expect(journal).toEqual(CLAWBOX_AGENTS_SECTIONS.map((s) => s.appendedLine));
    expect(added).toBe(CLAWBOX_AGENTS_SECTIONS.map((s) => s.payload).join(""));
  });
});

/**
 * Who updates OpenClaw (TASK-2902).
 *
 * Told "update OpenClaw", the assistant took the core's own updater (the
 * gateway tool's `update.run`); on a pinned box with a large session store it
 * stalled in phase "validating", rewriting the state database in a loop, until
 * it was stopped by hand, and its "failed: abandoned" record outlived
 * ClawBox's own move of the core. The pinned core has no setting that denies
 * that one action alone, so the rule is the instruction, and it goes in
 * AGENTS.md under a marker of its own: every box in the field already carries
 * the system-actions section, so text added there would reach no one.
 */
describe("gateway-pre-start tells the agent that OpenClaw is updated through System Update", () => {
  const UPDATE_RULE = "## OpenClaw updates on this ClawBox";
  let agents: string;

  beforeEach(() => {
    agents = path.join(workspace, "AGENTS.md");
    writeFileSync(guide, readFileSync(TEMPLATE, "utf-8"));
  });

  it("appends the rule to a field box's AGENTS.md that already carries the system-actions section", () => {
    const existing = "# AGENTS\n\n## ClawBox integration\n\nSee `CLAWBOX.md`.\n\n"
      + "## System actions on this ClawBox\n\nMine.\n\n"
      + "## Voice notes on this ClawBox\n\nMine too.\n\n"
      + "## Thinking level on this ClawBox\n\nMine as well.\n";
    writeFileSync(agents, existing);

    const { stdout } = run();

    expect(stdout).toContain("Appended the OpenClaw-updates rule to AGENTS.md");
    expect(stdout).not.toContain("Appended the system-actions rule");
    const after = readFileSync(agents, "utf-8");
    expect(after.startsWith(existing)).toBe(true);
    const rule = after.slice(existing.length);
    expect(rule.match(/^## OpenClaw updates on this ClawBox$/gm)).toHaveLength(1);
    // The one way, in the words the desktop uses, ClawBox's own confirmable
    // update tools beside it, and the two it must not take.
    expect(rule).toMatch(/only by a ClawBox update/);
    expect(rule).toMatch(/Settings -> Updates/);
    expect(rule).toMatch(/`update_check` and then `update_run` when the owner asks you/);
    expect(rule).toMatch(/not the gateway tool's `update\.run`/);
    expect(rule).toMatch(/not `openclaw update` in a shell/);
    expect(rule).toMatch(/not even when the owner asks you to update OpenClaw/);
    // What the leftover record is, so the agent does not try to "fix" it.
    expect(rule).toContain("\"OpenClaw update failed: abandoned\"");
    expect(rule).toMatch(/the box is fine/);
    expect(rule).toMatch(/do not try to repair it from a chat turn/);
  });

  it("appends it once, however many times the gateway starts", () => {
    writeFileSync(agents, "# AGENTS\n");

    run();
    const afterFirst = readFileSync(agents, "utf-8");
    const second = run();

    expect(second.stdout).not.toContain("Appended the OpenClaw-updates rule");
    expect(readFileSync(agents, "utf-8")).toBe(afterFirst);
    expect(afterFirst.split(UPDATE_RULE)).toHaveLength(2);
  });

  it("writes the same bytes as the heartbeat's copy of the sections", () => {
    const section = CLAWBOX_AGENTS_SECTIONS.find((s) => s.heading === UPDATE_RULE);
    expect(section, "the heartbeat's copy has no OpenClaw-updates section").toBeDefined();
    writeFileSync(agents, "# AGENTS\n");

    run();

    expect(readFileSync(agents, "utf-8")).toContain(section?.payload ?? "(none)");
    expect(section?.appendedLine).toBe("Appended the OpenClaw-updates rule to AGENTS.md");
  });
});

describe("the Settings names in a box's own files (TASK-3907)", () => {
  // What every box set up before the pages were renamed has in its two files.
  const OLD_AGENTS: [string, string][] = [
    ["Settings -> AI, Voice or Chat apps and email", "Settings -> Providers, Voice or Channels"],
    ["tray, or Settings -> Restart and reset.", "tray, not Settings -> System."],
    ["Settings -> Updates, or", "Settings -> System Update, or"],
    ["Settings -> AI -> AI on this box -> Whisper", "Settings -> Local AI -> Whisper"],
    ["ClawBox AI under Settings -> AI for", "ClawBox AI under Settings -> Providers for"],
  ];
  const OLD_GUIDE = `is the power menu in the desktop tray. What is NOT on Settings → System is any power button — that
tab holds the harness picker, the performance mode, the read-only device stats and the system
password. The update is under Settings → About. The device name is the Local URL card under
Settings → Network, and saving it reboots the box.`;
  const OWN = "\nOwner note: Settings -> System is where I look first.\n";

  it("replaces ClawBox's own old sentences, once, and nothing the owner wrote", () => {
    const agents = path.join(workspace, "AGENTS.md");
    writeFileSync(agents, "# AGENTS\n");
    run();
    const newAgents = readFileSync(agents, "utf-8");
    const newGuide = readFileSync(guide, "utf-8");
    let oldAgents = newAgents;
    for (const [now, before] of OLD_AGENTS) {
      expect(oldAgents).toContain(now);
      oldAgents = oldAgents.replace(now, before);
    }
    const oldGuide = newGuide
      .replace("(Settings → AI, Voice, Chat apps and email)", "(Settings → Providers, Voice, Channels)")
      .replace(/is the power menu in the desktop tray, or [\s\S]*?reboots the box\./, OLD_GUIDE);
    expect(oldGuide).toContain(OLD_GUIDE);
    writeFileSync(agents, oldAgents + OWN);
    writeFileSync(guide, oldGuide + OWN);
    chmodSync(agents, 0o640);

    const first = run();

    expect(readFileSync(agents, "utf-8")).toBe(newAgents + OWN);
    expect(readFileSync(guide, "utf-8")).toBe(newGuide + OWN);
    expect(statSync(agents).mode & 0o777).toBe(0o640);
    expect(first.stdout).toContain("Brought the Settings names in AGENTS.md up to date");
    expect(run().stdout).not.toContain("Brought the Settings names");
  });

  it("does not hold the gateway up when it cannot be done", () => {
    writeFileSync(path.join(workspace, "AGENTS.md"), "# AGENTS\n");
    const res = runRaw(TEMPLATE, { prelude: ['python3() { case "${2:-}" in */AGENTS.md) return 1 ;; esac; command python3 "$@"; }'] });
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("could not bring the Settings names in");
  });
});
