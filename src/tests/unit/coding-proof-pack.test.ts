/**
 * The proof pack, the pure half (src/lib/coding-proof-pack.ts): the builder
 * marks every section present, missing or not applicable — never left out —
 * with a reason; a pack reads back leniently; the owner's markdown copy; the
 * public part a pull request carries, which holds no output, command, path,
 * host name or credential; and a project's settings and who may change them.
 */
import { describe, expect, it } from "vitest";
import type { RunAcceptance } from "@/lib/coding-acceptance";
import {
  acceptanceProofFacts,
  applyProjectProofPackPatch,
  buildProofPack,
  DEFAULT_PROJECT_PROOF_PACK,
  MAX_PROOF_COMMITS,
  MAX_PROOF_DIFF_FILES,
  parseProjectProofPack,
  parseProofPack,
  projectProofPackRow,
  PROOF_BEGIN,
  PROOF_END,
  PROOF_OUTPUT_CHARS,
  PROOF_PUBLISH_MODES,
  publicProofSection,
  readProjectProofPackPatch,
  renderProofPackMarkdown,
  withProofSection,
  type ProofPack,
  type ProofPackFacts,
} from "@/lib/coding-proof-pack";

const RUN = "run-abcd1234";

function facts(over: Partial<ProofPackFacts> = {}): ProofPackFacts {
  return {
    runId: RUN,
    writtenAt: 1_700_000_000_000,
    complete: true,
    finishSteps: { verdict: "passed", checkedAt: 1, steps: [{ id: "node-lint", name: "Lint", command: "node_modules/.bin/eslint 'src/a.ts'", result: "pass", reason: null, durationMs: 1200, output: "clean" }] },
    acceptance: { status: "not_applicable", reason: "the run was not held to acceptance checks" },
    diff: { files: [{ path: "src/a.ts", added: 3, removed: 1 }], commits: [{ sha: "abc1234", subject: "Add a" }], commitCount: 1 },
    screens: { status: "not_applicable", reason: "no file the run changed shows on a screen" },
    custom: { status: "not_applicable", reason: "the project set no proof command" },
    pr: null,
    ...over,
  };
}

describe("buildProofPack", () => {
  it("keeps every section, each present or absent with a reason", () => {
    const pack = buildProofPack(facts());
    expect(pack).toMatchObject({ version: 1, runId: RUN, complete: true, reason: null, pr: null });
    expect(pack.finishSteps).toMatchObject({ status: "present", verdict: "passed", steps: [expect.objectContaining({ id: "node-lint", result: "pass" })] });
    expect(pack.acceptance).toEqual({ status: "not_applicable", reason: "the run was not held to acceptance checks", state: null, checks: [] });
    expect(pack.diff).toMatchObject({ status: "present", totals: { files: 1, added: 3, removed: 1, commits: 1 } });
    expect(pack.screens).toMatchObject({ status: "not_applicable", reason: expect.stringContaining("shows on a screen") });
    expect(pack.custom).toMatchObject({ status: "not_applicable", reason: "the project set no proof command", command: null, output: "" });
  });

  it("never leaves an absent section without a reason, and says why a pack is not complete", () => {
    const pack = buildProofPack(facts({ complete: false, reason: "", diff: { status: "missing", reason: "   " }, screens: { shots: [], reason: null } }));
    expect(pack.complete).toBe(false);
    expect(pack.reason).toBeTruthy();
    expect(pack.diff).toMatchObject({ status: "missing", reason: "no reason was recorded" });
    // No shot taken is a missing section, not an empty present one.
    expect(pack.screens).toMatchObject({ status: "missing", reason: "no screenshot could be taken", shots: [] });
  });

  it("caps the lists and counts what the caps leave out", () => {
    const files = Array.from({ length: MAX_PROOF_DIFF_FILES + 25 }, (_, i) => ({ path: `f${i}.txt`, added: 2, removed: 1 }));
    const commits = Array.from({ length: MAX_PROOF_COMMITS + 5 }, (_, i) => ({ sha: `abc${String(i).padStart(4, "0")}`, subject: `c${i}` }));
    const pack = buildProofPack(facts({
      diff: { files, commits, commitCount: 80 },
      custom: { command: "make proof", exitCode: 0, timedOut: false, durationMs: 10, output: `${"x".repeat(9_000)}END`, files: ["proof-file-a", "proof-file-b", "proof-file-c", "proof-file-d", "proof-file-e", "proof-file-f"] },
    }));
    expect(pack.diff.files).toHaveLength(MAX_PROOF_DIFF_FILES);
    expect(pack.diff.totals).toEqual({ files: MAX_PROOF_DIFF_FILES + 25, added: 2 * (MAX_PROOF_DIFF_FILES + 25), removed: MAX_PROOF_DIFF_FILES + 25, commits: 80 });
    expect(pack.diff.reason).toContain("25 more changed files");
    expect(pack.diff.commits).toHaveLength(MAX_PROOF_COMMITS);
    expect(pack.custom.output.length).toBeLessThanOrEqual(PROOF_OUTPUT_CHARS);
    expect(pack.custom.output.endsWith("END")).toBe(true);
    expect(pack.custom.files).toHaveLength(5);
  });

  it("says what git could not give beside the totals, in the markdown and in the public part", () => {
    const why = "git could not count the run's commits: at least 50";
    const pack = buildProofPack(facts({ diff: { files: [{ path: "a.ts", added: 1, removed: 0 }], commits: [], commitCount: 50, reason: why } }));
    expect(pack.diff).toMatchObject({ status: "present", reason: why, totals: { commits: 50 } });
    expect(renderProofPackMarkdown(pack)).toContain(`## Diff — present — ${why}`);
    expect(publicProofSection(pack, "summary")).toContain(`- Diff: 1 file changed, +1 −0, 50 commits — ${why}`);
  });

  it("names the pull request only when it has a number and an address", () => {
    expect(buildProofPack(facts({ pr: { number: 7, url: "https://example.com/o/r/pull/7" } })).pr).toEqual({ number: 7, url: "https://example.com/o/r/pull/7" });
    expect(buildProofPack(facts({ pr: { number: null, url: null } })).pr).toBeNull();
  });
});

describe("acceptanceProofFacts", () => {
  const base: RunAcceptance = { minFiles: 3, given: true, checks: [], state: "ready", results: [], rounds: 0, fixRounds: 0, drafts: 0, outside: [], checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null };

  it("is not applicable without a list, with the reason", () => {
    expect(acceptanceProofFacts(null)).toEqual({ status: "not_applicable", reason: "the run was not held to acceptance checks" });
    expect(acceptanceProofFacts({ ...base, state: "unchecked", note: "it drafted none" })).toEqual({ status: "not_applicable", reason: "the run had no acceptance checks: it drafted none" });
  });

  it("carries each check's result and the deliverable's, not checked where none came", () => {
    const a: RunAcceptance = {
      ...base,
      state: "failed",
      note: "c2 failed",
      checks: [{ id: "c1", text: "tests pass", evidence: "test", origin: "owner" }, { id: "c2", text: "page loads", evidence: "screenshot", origin: "owner" }, { id: "c3", text: "docs", evidence: "file", origin: "owner" }],
      results: [{ id: "c1", result: "pass", evidence: "ran them", checkedAt: 1 }, { id: "c2", result: "fail", evidence: "404", checkedAt: 1 }, { id: "deliverable", result: "pass", evidence: "file is there", checkedAt: 1 }],
    };
    const out = acceptanceProofFacts(a);
    expect(out).toEqual({
      state: "failed",
      note: "c2 failed",
      checks: [
        { id: "c1", text: "tests pass", result: "pass", evidence: "ran them" },
        { id: "c2", text: "page loads", result: "fail", evidence: "404" },
        { id: "c3", text: "docs", result: "not_checked", evidence: null },
        { id: "deliverable", text: "the run's deliverable", result: "pass", evidence: "file is there" },
      ],
    });
  });
});

describe("parseProofPack", () => {
  it("reads back what was written", () => {
    const pack = buildProofPack(facts({ pr: { number: 3, url: "https://example.com/pull/3" } }));
    expect(parseProofPack(JSON.parse(JSON.stringify(pack)))).toEqual(pack);
  });

  it("refuses what is not a pack of a run", () => {
    expect(parseProofPack(null)).toBeNull();
    expect(parseProofPack({ version: 2, runId: RUN })).toBeNull();
    expect(parseProofPack({ version: 1, runId: "../etc" })).toBeNull();
  });

  it("reads a broken section as missing, says why, and drops entries that do not parse", () => {
    const raw = JSON.parse(JSON.stringify(buildProofPack(facts({
      custom: { command: "make proof", exitCode: 0, timedOut: false, durationMs: 5, output: "ok", files: ["proof-file-a.txt"] },
    })))) as Record<string, unknown>;
    raw.diff = "nonsense";
    (raw.custom as Record<string, unknown>).files = ["proof-file-a.txt", "../../escape", 4];
    (raw.screens as Record<string, unknown>).status = "missing";
    (raw.screens as Record<string, unknown>).reason = "";
    const pack = parseProofPack(raw)!;
    expect(pack.diff).toMatchObject({ status: "missing", reason: "this section could not be read" });
    expect(pack.custom.files).toEqual(["proof-file-a.txt"]);
    expect(pack.screens.reason).toBeTruthy();
    expect(pack.complete).toBe(true);
  });
});

describe("renderProofPackMarkdown", () => {
  it("shows every section with its status, its reason or what it holds", () => {
    const md = renderProofPackMarkdown(buildProofPack(facts({
      custom: { command: "make proof", exitCode: 2, timedOut: false, durationMs: 1500, output: "has ``` inside", files: ["proof-file-log.txt"], reason: "it exited 2" },
    })));
    expect(md).toContain(`# Proof pack — ${RUN}`);
    expect(md).toContain("## Finish steps — present");
    expect(md).toContain("| Lint |");
    expect(md).toContain("## Acceptance checks — not applicable — the run was not held to acceptance checks");
    expect(md).toContain("1 file changed, +3 −1, 1 commit");
    expect(md).toContain("## Screens — not applicable");
    expect(md).toContain("## Custom proof — present — it exited 2");
    expect(md).toContain("`proof-file-log.txt`");
    // The output cannot close its own fence.
    expect(md).toContain("````text\nhas ``` inside\n````");
  });

  it("keeps a backslash in a cell from un-escaping the pipe after it", () => {
    const md = renderProofPackMarkdown(buildProofPack(facts({
      finishSteps: { verdict: "passed", checkedAt: 1, steps: [{ id: "s1", name: "a\\|b", command: "c", result: "pass", reason: null, durationMs: 1, output: "" }] },
    })));
    // `a\|b` escaped: the backslash doubled, then the pipe escaped, so the row keeps its five cells.
    expect(md).toContain("| a\\\\\\|b |");
  });
});

describe("publicProofSection", () => {
  const HOST = "buildbox-7";
  const TOKEN = `ghp_${"A1b2C3d4E5".repeat(4)}`;
  const leaky = (): ProofPack => buildProofPack(facts({
    complete: true,
    finishSteps: { verdict: "failed", checkedAt: 1, steps: [
      { id: "custom-deploy", name: "Deploy check", command: `curl -H "Authorization: token ${TOKEN}" http://${HOST}.local:8080/health`, result: "fail", reason: `it could not be started: spawn /srv/ci/${HOST}/bin/check ENOENT`, durationMs: 10, output: `GET http://${HOST}:8080 failed\n/home/someone/work/app/log.txt\n${TOKEN}` },
    ] },
    acceptance: { state: "passed", checks: [{ id: "c1", text: `curl http://${HOST}/ shows the page`, result: "pass", evidence: `ran it on ${HOST} with ${TOKEN}` }] },
    diff: { status: "missing", reason: `git could not read /srv/ci/${HOST}/repo on ${HOST} (token ${TOKEN})` },
    screens: { status: "missing", reason: `the preview at http://${HOST}.local:3000 did not answer; see /var/log/preview.log` },
    custom: { command: `scp out.bin ${HOST}:/srv/data && echo ${TOKEN}`, exitCode: 1, timedOut: false, durationMs: 20, output: `copied to /srv/data on ${HOST}\nTOKEN=${TOKEN}`, files: ["proof-file-out.txt"], reason: `it exited 1 on ${HOST} in /opt/${HOST}/x` },
  }));

  for (const mode of ["summary", "detailed"] as const) {
    it(`(${mode}) holds no absolute path, host name or token, no output and no command`, () => {
      const section = publicProofSection(leaky(), mode, { hostNames: [HOST] })!;
      expect(section).not.toBeNull();
      expect(section).not.toContain(HOST);
      expect(section).not.toContain(TOKEN);
      expect(section).not.toMatch(/\/(srv|home|var|opt)\//);
      expect(section).not.toContain("curl");
      expect(section).not.toContain("scp");
      expect(section).not.toContain("copied to");
      expect(section).not.toContain("ENOENT");
      // What it does say: the run, where the full pack is, and one line per section.
      expect(section.startsWith(PROOF_BEGIN)).toBe(true);
      expect(section.endsWith(PROOF_END)).toBe(true);
      expect(section).toContain(`\`${RUN}\``);
      expect(section).toContain("on the run's page in the Coding Agent app");
      for (const title of ["Finish steps", "Acceptance checks", "Diff", "Screens", "Custom proof"]) expect(section).toMatch(new RegExp(`^- ${title}: `, "m"));
      expect(section).toContain("- Diff: missing — git could not read <path>");
      expect(section).toContain("- Custom proof: failed (exit 1)");
    });
  }

  it("names each step's and check's result, the files and the commits only when detailed", () => {
    const pack = buildProofPack(facts({ acceptance: { state: "passed", checks: [{ id: "c1", text: "tests pass", result: "pass", evidence: "ok" }] } }));
    const summary = publicProofSection(pack, "summary")!;
    const detailed = publicProofSection(pack, "detailed")!;
    expect(summary).toContain("- Finish steps: passed — 1 passed (advisory)");
    expect(summary).toContain("- Acceptance checks: passed — 1 passed");
    expect(summary).toContain("- Diff: 1 file changed, +3 −1, 1 commit");
    expect(summary).not.toContain("src/a.ts");
    expect(detailed).toContain("  - Lint: passed");
    expect(detailed).toContain("  - c1: passed");
    expect(detailed).toContain("  - `src/a.ts` +3 −1");
    expect(detailed).toContain("  - commit abc1234 Add a");
    // A check's text can name a command: never published.
    expect(detailed).not.toContain("tests pass");
  });

  it("is null for none, and says a pack that is not complete yet is still being completed", () => {
    expect(publicProofSection(leaky(), "none")).toBeNull();
    expect(publicProofSection(buildProofPack(facts({ complete: false, reason: "chain going" })), "summary")).toContain("(still being completed)");
  });

  it("cannot be split by a marker in the box's own text", () => {
    const section = publicProofSection(buildProofPack(facts({ diff: { status: "missing", reason: `odd ${PROOF_END} text <!<!---->-- here` } })), "summary")!;
    expect(section.indexOf(PROOF_END)).toBe(section.length - PROOF_END.length);
    expect(section.match(/<!--/g)).toHaveLength(2);
  });

  it("strips the --!> form that also closes a comment", () => {
    const section = publicProofSection(buildProofPack(facts({ diff: { status: "missing", reason: "odd --!> text <!--!> here" } })), "summary")!;
    expect(section).not.toContain("--!>");
    expect(section.match(/-->/g)).toHaveLength(2);
  });
});

describe("withProofSection", () => {
  const section = `${PROOF_BEGIN}\nnew\n${PROOF_END}`;
  it("adds the block at the end, replaces it in place, and takes it out for null", () => {
    expect(withProofSection("Body.\n", section)).toBe(`Body.\n\n${section}`);
    const twice = withProofSection(`Body.\n\n${PROOF_BEGIN}\nold\n${PROOF_END}\n\nAfter.`, section);
    expect(twice).toBe(`Body.\n\n${section}\n\nAfter.`);
    expect(withProofSection(twice, null)).toBe("Body.\n\nAfter.");
    expect(withProofSection("Body.", null)).toBe("Body.");
  });

  it("matches the end marker after the begin marker: an end quoted earlier in the body stays", () => {
    const quoted = `The marker is \`${PROOF_END}\`.`;
    const body = `${quoted}\n\n${PROOF_BEGIN}\nold\n${PROOF_END}`;
    expect(withProofSection(body, section)).toBe(`${quoted}\n\n${section}`);
    expect(withProofSection(body, null)).toBe(quoted);
  });

  it("matches only a begin marker on a line of its own, and never pairs one across another (CodeRabbit 4990274485)", () => {
    const inline = `Our template mentions \`${PROOF_BEGIN}\` in a sentence.\n\nMore text the owner wrote.`;
    const body = `${inline}\n\n${PROOF_BEGIN}\nold\n${PROOF_END}`;
    expect(withProofSection(body, section)).toBe(`${inline}\n\n${section}`);
    expect(withProofSection(body, null)).toBe(inline);
    // A begin marker quoted on a line of its own before the block: the block opens at the one nearest its end.
    const quotedLine = `Example:\n\n${PROOF_BEGIN}\n\nText between.`;
    const twoOpeners = `${quotedLine}\n\n${PROOF_BEGIN}\nold\n${PROOF_END}\n\nAfter.`;
    expect(withProofSection(twoOpeners, section)).toBe(`${quotedLine}\n\n${section}\n\nAfter.`);
    expect(withProofSection(twoOpeners, null)).toBe(`${quotedLine}\n\nAfter.`);
    // Line endings as a body may come back from GitHub.
    expect(withProofSection(`Body.\r\n\r\n${PROOF_BEGIN}\r\nold\r\n${PROOF_END}`, null)).toBe("Body.");
  });
});

describe("a project's settings", () => {
  it("defaults to the safe summary, screenshots on, no command, 300 s", () => {
    expect(PROOF_PUBLISH_MODES).toEqual(["summary", "detailed", "none"]);
    expect(parseProjectProofPack(undefined)).toEqual({ publish: "summary", screens: true, command: null, timeoutSec: 300 });
    expect(DEFAULT_PROJECT_PROOF_PACK.publish).toBe("summary");
  });

  it("reads leniently: a field that does not parse is the default, a refused command is never kept", () => {
    expect(parseProjectProofPack({ publish: "everything", screens: "yes", command: "pkill -f node", timeoutSec: 5 })).toEqual(DEFAULT_PROJECT_PROOF_PACK);
    expect(parseProjectProofPack({ publish: "none", screens: false, command: "  make proof  ", timeoutSec: 900 })).toEqual({ publish: "none", screens: false, command: "make proof", timeoutSec: 900 });
    expect(parseProjectProofPack({ command: "a\nb" }).command).toBeNull();
  });

  it("keeps a command and the time box the owner's alone; detailed publishing is judged against the stored mode (CodeRabbit 4990274491)", () => {
    expect(readProjectProofPackPatch({ command: "make proof" }, false)).toMatchObject({ ok: false, ownerOnly: true });
    // Keeping `detailed` is the assistant's too; raising to it is refused by the settings door (raisesProofPublish).
    expect(readProjectProofPackPatch({ publish: "detailed" }, false)).toEqual({ ok: true, patch: { publish: "detailed" } });
    expect(readProjectProofPackPatch({ timeoutSec: 60 }, false)).toMatchObject({ ok: false, ownerOnly: true });
    expect(readProjectProofPackPatch({ command: "make proof", publish: "detailed", timeoutSec: 60 }, true)).toEqual({ ok: true, patch: { command: "make proof", publish: "detailed", timeoutSec: 60 } });
  });

  it("lets anyone in the door publish less, switch screenshots and clear the command", () => {
    expect(readProjectProofPackPatch({ publish: "none", screens: false, command: null }, false)).toEqual({ ok: true, patch: { publish: "none", screens: false, command: null } });
    expect(readProjectProofPackPatch({ publish: "summary", command: "" }, false)).toEqual({ ok: true, patch: { publish: "summary", command: null } });
  });

  it("refuses what it cannot take, whole", () => {
    expect(readProjectProofPackPatch("x", true)).toMatchObject({ ok: false });
    expect(readProjectProofPackPatch({ colour: "red" }, true)).toMatchObject({ ok: false, error: expect.stringContaining("colour") });
    expect(readProjectProofPackPatch({ publish: "all" }, true)).toMatchObject({ ok: false });
    expect(readProjectProofPackPatch({ timeoutSec: 9 }, true)).toMatchObject({ ok: false });
    expect(readProjectProofPackPatch({ timeoutSec: 901 }, true)).toMatchObject({ ok: false });
    expect(readProjectProofPackPatch({ command: "pkill -f next" }, true)).toMatchObject({ ok: false });
    expect(readProjectProofPackPatch({ screens: "off" }, true)).toMatchObject({ ok: false });
    expect(readProjectProofPackPatch({ project: "site" }, true)).toMatchObject({ ok: false, error: expect.stringContaining("Nothing to change") });
  });

  it("applies a patch, and keeps only what differs from the defaults as a row", () => {
    const next = applyProjectProofPackPatch(DEFAULT_PROJECT_PROOF_PACK, { command: "make proof", screens: false });
    expect(next).toEqual({ publish: "summary", screens: false, command: "make proof", timeoutSec: 300 });
    expect(projectProofPackRow(next)).toEqual({ screens: false, command: "make proof" });
    expect(projectProofPackRow(applyProjectProofPackPatch(next, { command: null, screens: true }))).toBeNull();
  });
});
