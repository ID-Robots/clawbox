// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/** docs/design/two-looks/theme.js, which every app copies: who it listens to, and what it shows when nobody answers. */
const code = fs.readFileSync(path.join(process.cwd(), "docs/design/two-looks/theme.js"), "utf-8");

function page({ framed, system = "dark", stored = null as string | null }: { framed: boolean; system?: string; stored?: string | null }) {
  const attributes = new Map<string, string>();
  const root = { getAttribute: (n: string) => attributes.get(n) ?? null, setAttribute: (n: string, v: string) => attributes.set(n, v), removeAttribute: (n: string) => attributes.delete(n) };
  const parent = { postMessage: vi.fn() };
  const window = Object.assign(new EventTarget(), {
    parent: {} as unknown,
    matchMedia: () => ({ matches: system === "light", addEventListener: () => {} }),
  });
  // An app's frame has an opaque origin: reading the property throws.
  Object.defineProperty(window, "localStorage", { get: () => { if (framed) throw new Error("SecurityError"); return { getItem: () => stored, setItem: () => {}, removeItem: () => {} }; } });
  window.parent = framed ? parent : window;
  let giveUp = () => {};
  new Function("window", "document", "setTimeout", code)(window, { documentElement: root }, (run: () => void) => { giveUp = run; });
  const hear = (source: unknown, data: unknown) => window.dispatchEvent(Object.assign(new Event("message"), { source, data }));
  return { look: () => attributes.get("data-theme"), waits: () => attributes.has("data-theme-wait"), parent, window, hear, giveUp: () => giveUp() };
}

describe("the kit's theme.js", () => {
  it("asks the desktop once, shows no words until it answers, and follows every change", () => {
    const app = page({ framed: true });
    expect(app.parent.postMessage.mock.calls).toEqual([[{ clawboxTheme: "ask" }, "*"]]);
    expect(app.waits()).toBe(true);
    app.hear(app.parent, { clawboxTheme: "light" });
    expect([app.look(), app.waits()]).toEqual(["light", false]);
    app.hear(app.parent, { clawboxTheme: "dark" });
    expect(app.look()).toBe("dark");
  });

  it("hears its parent only, and only the two looks", () => {
    const app = page({ framed: true });
    app.hear(app.parent, { clawboxTheme: "dark" });
    for (const source of [{}, app.window, null]) app.hear(source, { clawboxTheme: "light" });
    for (const data of [null, "light", { clawboxTheme: "ask" }, { clawboxTheme: "<b>" }]) app.hear(app.parent, data);
    expect(app.look()).toBe("dark");
    // Alone, the page is its own parent: it does not take the look from itself either.
    const alone = page({ framed: false });
    alone.hear(alone.window, { clawboxTheme: "light" });
    expect(alone.look()).toBe("dark");
  });

  it("without ClawBox takes the stored choice, then the system's", () => {
    expect(page({ framed: false, system: "light" }).look()).toBe("light");
    expect(page({ framed: false, system: "light", stored: "dark" }).look()).toBe("dark");
    const silent = page({ framed: true, system: "light" });
    silent.giveUp();
    expect([silent.look(), silent.waits()]).toEqual(["light", false]);
  });
});
