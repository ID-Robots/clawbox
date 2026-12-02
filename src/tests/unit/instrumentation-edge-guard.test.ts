import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";

/**
 * That the boot file's Node-only requires are unreachable from its Edge bundle.
 *
 * Next builds `src/instrumentation.ts` twice, once per runtime. In the Edge copy
 * `process.env.NEXT_RUNTIME` is the constant `edge`, and an early `return` on it
 * makes every `require()` below it unreachable, so the Node modules those
 * requires load (the config store, openclaw-config and everything they import)
 * are never traced for Edge. A `require()` in a function with no such return IS
 * traced, and every `process.kill`, `fs` and `child_process` use in the modules
 * it pulls in became a "not supported in the Edge Runtime" warning in the
 * update's build log: 245 of them, measured.
 *
 * `register()` already returns first. `sharedBrowserMigration` is declared
 * outside it, so it did not, and this pins that it does. Read from the boot
 * file, as the other instrumentation tests do: the requires only resolve inside
 * the Next build.
 */

const source = fs.readFileSync(path.join(process.cwd(), "src", "instrumentation.ts"), "utf8");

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

describe("the boot file's requires and the Edge bundle", () => {
  it("returns on Edge before sharedBrowserMigration requires anything", () => {
    const at = source.indexOf("function sharedBrowserMigration(");
    expect(at).toBeGreaterThan(-1);
    const body = blockAt(source.indexOf("{", source.indexOf(") {", at)));
    const guard = body.indexOf("process.env.NEXT_RUNTIME === 'edge') return");
    expect(guard).toBeGreaterThan(-1);
    expect(body.indexOf("require(")).toBeGreaterThan(guard);
  });
});
