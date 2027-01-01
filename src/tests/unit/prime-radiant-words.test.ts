import { describe, expect, it } from "vitest";
import { pageLabel } from "@/components/prime-radiant-ui";
import { changeText } from "@/components/prime-radiant/changes";
import { translations } from "@/lib/translations";

/** The words Prime Radiant puts in place of the box's own names for pages and changes. */
const say = (locale: "en" | "bg") => (key: string, params: Record<string, string | number> = {}) =>
  (translations[locale][key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ""));

describe("pageLabel", () => {
  it("reads a page's file name as words, and keeps the dashes of a date", () => {
    expect(pageLabel("concepts/keep-the-tiles.md")).toBe("Keep the tiles");
    expect(pageLabel("notes/visit_2026-01-05.md")).toBe("Visit 2026-01-05");
    expect(pageLabel("loose.md")).toBe("Loose");
  });
});

describe("changeText", () => {
  it("says what a change was, in the owner's language", () => {
    expect(changeText(say("en"), "ingest: acme-overview.md")).toBe("Read from acme-overview.md");
    expect(changeText(say("en"), "ingest: 3 documents")).not.toContain("ingest");
    expect(changeText(say("bg"), "verify: sales/acme-widgets/hq-city")).not.toMatch(/verify|hq-city|[a-z]{4}/i);
  });

  it("says that the system settled contradictions, never that a fact was confirmed", () => {
    const subject = "settle: 4 contradictions with the answer in the sources";
    expect(changeText(say("en"), subject)).toBe("Clear contradictions settled by the system");
    expect(changeText(say("bg"), subject)).toBe("Ясни противоречия, решени от системата");
  });

  it("names the change an undo took back", () => {
    const text = changeText(say("en"), "revert: abc1234 ingest: acme-overview.md");
    expect(text).toContain("Read from acme-overview.md");
    expect(text).not.toContain("abc1234");
  });

  it("shows a change it has no sentence for as the box wrote it", () => {
    expect(changeText(say("en"), "tidy the shed")).toBe("tidy the shed");
  });
});
