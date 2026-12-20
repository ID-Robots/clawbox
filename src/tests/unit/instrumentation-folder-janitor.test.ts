import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";

/**
 * That `register()` arms the coding folder janitor ONLY where the janitor's
 * own predicate (`mayArm`) allows it: the device's own account, or the
 * installed service on the box's own user.
 *
 * The janitor is on by default and its scope is the whole project folder —
 * `~/Projects` unless the owner chose another. Under `bun run dev` on a
 * developer's machine that is the developer's own folder, and ten minutes
 * after the dev server starts the first pass would remove their idle
 * worktrees and move their second clones to a trash. So the boot hook keeps it
 * behind `mayArm()`, and says so in one line when it does not arm it. The
 * other device-account jobs (git identity cleanup, browser repair, default
 * project folder) stay behind `onDeviceAccount`.
 *
 * Read from the boot file, like the other instrumentation tests: `register()`
 * pulls its dependencies in through `require()` to keep Node APIs out of
 * Next's Edge bundle, and those requires only resolve inside the Next build.
 * What regresses silently is the WIRING, so the wiring is what this pins. The
 * predicate and the janitor's own second lock (`start()` refuses where
 * `mayArm` does) are behaviour, and coding-folder-janitor.test.ts covers them.
 */

const BOOT_FILE = path.join(process.cwd(), "src", "instrumentation.ts");
const source = fs.readFileSync(BOOT_FILE, "utf8");

/** The `{ … }` block that opens at `open` (the index of its `{`). */
function blockAt(open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error("unbalanced block");
}

const GUARD = "if (folderJanitor.mayArm()) {";

describe("boot arms the coding folder janitor only where it may", () => {
  const load = source.indexOf("require('./lib/coding-folder-janitor')");

  it("loads and starts the janitor in exactly one place", () => {
    expect(load).toBeGreaterThan(-1);
    expect(source.indexOf("require('./lib/coding-folder-janitor')", load + 1)).toBe(-1);
    expect(source.match(/folderJanitor\.start\(\)/g)).toHaveLength(1);
  });

  it("keeps the start inside the janitor's own `mayArm()` guard, not `onDeviceAccount`", () => {
    const guard = source.indexOf(GUARD, load);
    expect(guard).toBeGreaterThan(load);
    expect(source.indexOf(GUARD, guard + 1)).toBe(-1);
    const block = blockAt(source.indexOf("{", guard));
    expect(block).toMatch(/^\{\s*folderJanitor\.start\(\)\s*\}$/);
    // Nothing between the load and the guard but the guard itself.
    expect(source.slice(load, guard)).toMatch(/^require\('\.\/lib\/coding-folder-janitor'\)\s*$/);
    // And no `onDeviceAccount` block around it: that one is /home/clawbox only.
    const outer = source.lastIndexOf("if (onDeviceAccount) {", load);
    expect(outer).toBeGreaterThan(-1);
    const open = source.indexOf("{", outer);
    expect(open + blockAt(open).length).toBeLessThan(load);
  });

  it("says so where it may not, rather than arming it", () => {
    const guard = source.indexOf(GUARD, load);
    const block = blockAt(source.indexOf("{", guard));
    const rest = source.slice(source.indexOf("{", guard) + block.length);
    expect(rest).toMatch(/^\s*else\s*\{\s*console\.log\('\[instrumentation\] Not the device account or its service: the coding folder janitor is not armed'\)/);
  });

  it("does not let a janitor that fails to load stop the box booting", () => {
    const before = source.slice(Math.max(0, load - 2000), load);
    expect(before.lastIndexOf("try {")).toBeGreaterThan(-1);
    const after = source.slice(load, load + 900);
    expect(after).toMatch(/catch \(err\)[\s\S]*Could not arm the coding folder janitor/);
  });
});
