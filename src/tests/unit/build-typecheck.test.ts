import { describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";

// `next build` type-checks the product sources under `strict`; nothing in the
// vitest suite did. So a product file could type-check NOWHERE and still be
// green everywhere a reviewer looked. It happened: this feature shipped
//
//     const sock = tls.connect({ socket: plain, ... }, () => resolve(sock));
//     sock.once("error", (err) => { ... });
//
// where `sock` is referenced inside its own initializer. vitest was green
// (esbuild strips types without checking them) and `bun run build` died at that
// line with TS7006 — the whole feature could not be deployed.
//
// WHY THE WHOLE PROJECT AND NOT JUST THIS FEATURE'S FILES. That was the first
// attempt, and it does not work: type-checking src/lib/smtp-client.ts (or even
// every product source) in a narrower program resolves `tls.connect` to its
// real signature and reports nothing. The error only exists in the FULL program
// — the same program `next build` builds — because of a declaration that only
// gets pulled in there. A check narrower than the build cannot stand in for the
// build.
//
// WHY ERRORS IN src/tests ARE TOLERATED. The repo carries 15 of them (2026-08),
// and `next build` never sees them: test files are outside its graph. Failing on
// those would make this test red on a tree that builds perfectly, which is how
// gates get switched off. The invariant worth holding is the one the build
// holds — no type error in a file the build compiles.

const REPO = path.resolve(__dirname, "../../..");
const TSC = path.join(REPO, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
const CAN_RUN = fs.existsSync(TSC);
const d = CAN_RUN ? describe : describe.skip;

/** "src/lib/smtp-client.ts(279,27): error TS7006: ..." → the path. */
const ERROR_LINE = /^(\S+?)\((\d+),(\d+)\): error TS\d+/;

d("the production build's type-check", () => {
  it("reports no type error in any file the build compiles", () => {
    const result = spawnSync(TSC, ["--noEmit", "-p", path.join(REPO, "tsconfig.json")], {
      cwd: REPO,
      encoding: "utf-8",
      maxBuffer: 32 * 1024 * 1024,
      // HEAP HEADROOM. Checking the WHOLE program is what makes this gate worth
      // having (see above) and it is also what makes it expensive: tsc peaks
      // around 4.5 GB on this tree (2026-12; 2.2 GB when this was written). V8's default ceiling sits
      // under that, so tsc died on "Ineffective mark-compacts near heap limit"
      // — SIGABRT, `status` null, no error lines to read — after 42 s, on a box
      // with 19 GB free. The gate went red without having reported on a single
      // type, which is the same failure as a gate that is green without
      // running: it is not measuring types, it is measuring the default heap.
      // Raised rather than removed, so a genuine runaway still stops.
      env: {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --max-old-space-size=6144`.trim(),
      },
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;

    // A gate that is green because it never ran is worse than no gate. tsc
    // that fails to launch, or whose output overflows maxBuffer, reports that
    // in `error` and leaves `status` null — and an empty `output` then has no
    // error lines in it to find.
    expect(result.error).toBeUndefined();
    // Killed by a signal is the third way to not-run, and the one that actually
    // happens (OOM). Named here because `status` alone fails as "expected null
    // not to be null", which says nothing about why.
    expect(
      result.signal,
      `tsc was killed by ${result.signal}; last output: ${output.slice(-400)}`,
    ).toBeNull();
    expect(result.status).not.toBeNull();

    const productErrors = output
      .split(/\r?\n/)
      .filter((line) => {
        const match = ERROR_LINE.exec(line);
        return match !== null && !match[1].replace(/\\/g, "/").startsWith("src/tests/");
      });

    expect(productErrors).toEqual([]);
  }, 300_000);
});
