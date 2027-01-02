import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTranslations } from "@/lib/call-translations";

/** What the assistant says first in a call (TASK-4243). */

const LOCALES = Object.keys(callTranslations) as (keyof typeof callTranslations)[];
const trOf = (locale: keyof typeof callTranslations) => (key: string, _english: string, params: Record<string, string> = {}) =>
  (callTranslations[locale] as Record<string, string>)[key].replace(/\{(\w+)\}/g, (_, name: string) => params[name]);

/** As the page has it after a load. */
async function load() {
  vi.resetModules();
  return (await import("@/lib/call/greeting")).callGreeting;
}

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe.each(LOCALES)("in %s", (locale) => {
  const tr = trOf(locale);

  it("has the name when it is known, and is whole without one", async () => {
    const callGreeting = await load();
    for (const resumed of [false, true]) {
      for (let i = 0; i < 3; i++) expect(callGreeting(tr, resumed, "Иван")).toContain("Иван");
      for (let i = 0; i < 3; i++) expect(callGreeting(tr, resumed)).not.toMatch(/[{}]|undefined|^[\s,、，]/);
    }
  });

  it("has other words each time, and after a pause never those of a new call", async () => {
    const callGreeting = await load();
    const fresh = Array.from({ length: 4 }, () => callGreeting(tr, false));
    const back = Array.from({ length: 4 }, () => callGreeting(tr, true));
    for (const said of [fresh, back]) said.slice(1).forEach((line, i) => expect(line).not.toBe(said[i]));
    expect(fresh.filter((line) => back.includes(line))).toEqual([]);
  });
});

it("has other words after a reload too, and in a browser that keeps nothing", async () => {
  const tr = trOf("en");
  const before = (await load())(tr, false);
  expect((await load())(tr, false)).not.toBe(before);
  vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } });
  const callGreeting = await load();
  expect(callGreeting(tr, false)).not.toBe(callGreeting(tr, false));
});

it("has words whatever the browser has kept", async () => {
  for (const kept of ["-5", "2.5", "x", "", "99"]) {
    vi.stubGlobal("localStorage", { getItem: () => kept, setItem: () => {} });
    expect((await load())(trOf("en"), false), kept).toMatch(/^[A-Z]/);
  }
});
