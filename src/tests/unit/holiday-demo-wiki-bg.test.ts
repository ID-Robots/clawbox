import { describe, expect, it } from "vitest";
import { inBulgarian, leafBg, wikiBg } from "@/lib/holiday-demo/prime-radiant-bg";
import { LEAVES } from "@/lib/holiday-demo/prime-radiant-pages";

/** Names that are the same in every language: file kinds, units, times. */
const SAME = /\b(kWh|Mbit|Documents|insurance\.pdf|PDF)\b/g;
const english = (text: string) => /[A-Za-z]{2,}/.test(text.replace(SAME, "")) || text.includes("undefined");

describe("the pretend wiki in Bulgarian (TASK-3907)", () => {
  it("has every title, sentence and fact of the household in Bulgarian", () => {
    const left = LEAVES.map(leafBg).flatMap((one) => [one.title, one.about, one.text ?? "", ...one.facts.map((f) => f.text)]).filter(english);
    expect(left).toEqual([]);
  });

  it("puts a page's body and a comparison into Bulgarian line by line", () => {
    expect(wikiBg("## Key facts\n\n- The lease ends on 31 August 2027.\n\n## Related\n\n- The greenhouse")).toBe("## Важни факти\n\n- Договорът изтича на 31 август 2027 г.\n\n## Свързани страници\n\n- Оранжерията");
    expect(wikiBg(" ## Key facts\n-- It costs 96 a year. (supported)\n+- It costs 96 a year. (confirmed)")).toBe(" ## Важни факти\n-- Струва 96 на година. (пише в документите)\n+- Струва 96 на година. (потвърдено)");
  });

  it("leaves what a person wrote, and an account's name, as they are", async () => {
    const box = inBulgarian(() => new Response(JSON.stringify({ owner: "Mira", pages: 134, why: "The wiki says 44.", mine: "My own words" }), { status: 201, headers: { "content-type": "application/json" } }));
    const answer = await box({ method: "GET", url: new URL("http://box/"), body: {} });
    expect(answer?.status).toBe(201);
    expect(await answer?.json()).toEqual({ owner: "Mira", pages: 134, why: "В уикито пише 44.", mine: "My own words" });
  });
});
