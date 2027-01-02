import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";

/**
 * That the sweep of leftover transcript temp files is actually ARMED.
 *
 * It removes what a crash mid-trim left beside a conversation, never the
 * conversation: that stays until the person clears it. A sweep that is written
 * and unit-tested but never called fails silently, so the call is pinned here.
 *
 * It reads the boot file rather than calling `register()` because that function
 * pulls its dependencies in through `require()` specifically to keep Node APIs
 * out of Next's Edge bundle, and none of the other things wired there
 * (the ClawKeep and memory schedulers) are covered at that level either. What
 * regressed was the WIRING, so the wiring is what this pins.
 *
 * The sweep's own behaviour — what it deletes, what it leaves, that it never
 * throws — is covered next door in `harness-transcript-store.test.ts`.
 */

const BOOT_FILE = path.join(process.cwd(), "src", "instrumentation.ts");
const source = fs.readFileSync(BOOT_FILE, "utf8");

describe("boot arms the transcript temp file sweep", () => {
  it("reaches for the transcript store", () => {
    expect(source).toContain("harness/transcript-store");
    expect(source).toContain("sweepTranscriptTemps");
  });

  it("calls it, rather than only importing it", () => {
    expect(source).toMatch(/sweepTranscriptTemps\s*\(/);
  });

  it("keeps it behind the Node-runtime guard", () => {
    // `register` runs in both runtimes. The sweep touches `fs`, so it has to
    // sit after the edge early-return or the edge bundle pulls the disk in.
    const guard = source.indexOf("NEXT_RUNTIME === 'edge'");
    const call = source.search(/sweepTranscriptTemps\s*\(/);
    expect(guard).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(guard);
  });

  it("does not let a failed sweep stop the box booting", () => {
    // This is housekeeping. A device that would not start because it could not
    // tidy up a leftover file is a far worse failure than the file.
    const call = source.search(/sweepTranscriptTemps\s*\(/);
    const after = source.slice(call, call + 600);
    expect(after).toMatch(/\.catch\(/);
  });
});
