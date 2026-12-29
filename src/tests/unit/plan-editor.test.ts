/**
 * The Create planner's pure editing (src/lib/plan-editor.ts): lists that
 * continue and end, indenting, bold and italics, the toolbar's bullets, what
 * each part of the text is drawn as, and the `[image N]` tokens.
 */
import { describe, expect, it } from "vitest";
import {
  continueList,
  imageToken,
  indentLines,
  insertPictures,
  insertText,
  placePictures,
  planMarkup,
  settlePictures,
  toggleBullets,
  toggleInline,
} from "@/lib/plan-editor";

const at = (v: string) => [v, v.length, v.length] as const;

describe("continueList", () => {
  it("continues bullets, numbers and checkboxes, keeping the indent", () => {
    expect(continueList(...at("- a"))?.value).toBe("- a\n- ");
    expect(continueList(...at("  * a"))?.value).toBe("  * a\n  * ");
    expect(continueList(...at("9. a"))?.value).toBe("9. a\n10. ");
    expect(continueList(...at("3) a"))?.value).toBe("3) a\n4) ");
    expect(continueList(...at("- [x] done"))?.value).toBe("- [x] done\n- [ ] ");
  });

  it("ends the list on an empty item and leaves plain lines, selections and a caret before the marker alone", () => {
    expect(continueList(...at("- a\n- "))).toEqual({ value: "- a\n", selectionStart: 4, selectionEnd: 4 });
    expect(continueList(...at("plain"))).toBeNull();
    expect(continueList("- abc", 2, 4)).toBeNull();
    expect(continueList("- abc", 0, 0)).toBeNull();
  });

  it("puts the caret after the new marker", () => {
    const r = continueList(...at("- a"));
    expect(r?.selectionStart).toBe("- a\n- ".length);
  });
});

describe("indentLines", () => {
  it("indents and outdents every selected line, and lets Tab leave a plain line", () => {
    expect(indentLines("- a\n- b", 0, 7, false)?.value).toBe("  - a\n  - b");
    expect(indentLines("  - a\n  - b", 0, 11, true)?.value).toBe("- a\n- b");
    expect(indentLines("plain", 2, 2, false)).toBeNull();
  });
});

describe("toolbar", () => {
  const bold = (v: string, from: number, to = from) => toggleInline(v, from, to, "**", "x");
  const italic = (v: string, from: number, to = from) => toggleInline(v, from, to, "_", "x");

  it("makes a selection bold or italic and back again, or inserts and selects a placeholder", () => {
    expect(bold("a b", 2, 3)).toEqual({ value: "a **b**", selectionStart: 4, selectionEnd: 5 });
    expect(bold("a **b**", 4, 5)).toEqual({ value: "a b", selectionStart: 2, selectionEnd: 3 });
    expect(toggleInline("", 0, 0, "_", "text")).toEqual({ value: "_text_", selectionStart: 1, selectionEnd: 5 });
    // At the end of a bold the same key steps out of it.
    expect(bold("**b**", 3)).toEqual({ value: "**b**", selectionStart: 5, selectionEnd: 5 });
  });

  it("styles every line of a selection on its own, past the line's own sign", () => {
    expect(bold("- a\n- b", 0, 7).value).toBe("- **a**\n- **b**");
    expect(bold("- **a**\n- **b**", 0, 15).value).toBe("- a\n- b");
  });

  it("takes a style off a run inside another of its kind without repeating a word", () => {
    expect(bold("__a **b** c__", 0, 13).value).toBe("a b c");
    expect(italic("*a _b_ c*", 0, 9).value).toBe("a b c");
    expect(bold("__**x**__", 0, 9).value).toBe("x");
  });

  it("writes italics inside a word with a star, since an underscore is only an underscore there", () => {
    expect(italic("прекрасно", 0, 4).value).toBe("*прек*расно");
    expect(italic("a word", 2, 6).value).toBe("a _word_");
  });

  it("turns lines into bullets, converts another style, and toggles them back off", () => {
    expect(toggleBullets("a\nb", 0, 3).value).toBe("- a\n- b");
    expect(toggleBullets("1. a\n- [ ] b\n## c", 0, 17).value).toBe("- a\n- b\n- c");
    expect(toggleBullets("- a\n- b", 0, 7).value).toBe("a\nb");
    expect(toggleBullets("", 0, 0)).toEqual({ value: "- ", selectionStart: 2, selectionEnd: 2 });
  });

  it("keeps the caret on its letter when one line becomes a bullet", () => {
    expect(toggleBullets("abc", 1, 1)).toEqual({ value: "- abc", selectionStart: 3, selectionEnd: 3 });
    expect(toggleBullets("- abc", 3, 3)).toEqual({ value: "abc", selectionStart: 1, selectionEnd: 1 });
  });

  it("puts inline text at the caret", () => {
    expect(insertText("ab", 1, 1, "X")).toEqual({ value: "aXb", selectionStart: 2, selectionEnd: 2 });
  });
});

describe("planMarkup", () => {
  /** Each line as `kind:text`, its styled runs as `kind(text)`. */
  const read = (text: string) => planMarkup(text).map((l) => [`${l.kind}${l.level || ""}:${text.slice(l.body, l.to)}`, ...l.inline.map((m) => `${m.kind}(${text.slice(m.start, m.end)})`)].join(" "));

  it("reads headings, lists, checkboxes, quotes and code", () => {
    expect(read("# A\n### B\n- c\n  2. d\n- [x] e\n> f\n```\n- g\n```\nh")).toEqual([
      "heading1:A", "heading3:B", "bullet:c", "number1:d", "check:e", "quote:f", "code:```", "code:- g", "code:```", "text:h",
    ]);
    // Not yet a heading or an item: the space is what makes it one.
    expect(read("#tag\n-5")).toEqual(["text:#tag", "text:-5"]);
  });

  it("reads bold, italics, one inside the other, code, a link and a picture — in any alphabet", () => {
    expect(read("**Каса** и _бележка_")).toEqual(["text:**Каса** и _бележка_ strong(Каса) em(бележка)"]);
    expect(read("***both*** `x` [site](https://a.b) [image 2]")[0]).toContain("strong(*both*) em(both) code(x) link(site) image([image 2])");
    // A bold being typed holds together at its spaces.
    expect(read("**two **")[0]).toContain("strong(two )");
  });

  it("leaves a sum, a file name and an escaped star alone", () => {
    for (const plain of ["5*3*2", "2**3**2", "snake_case_name", "\\*not\\*", "* ", "**", "a * b * c"]) expect(planMarkup(plain)[0].inline).toEqual([]);
  });

  it("reads a line of signs without stalling", () => {
    const start = performance.now();
    planMarkup(["*", "_", "`", "**a", "[a]("].map((s) => s.repeat(4_000 / s.length)).join("\n"));
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("image tokens", () => {
  it("removes a picture's tokens and renumbers the later ones, keeping indentation", () => {
    expect(imageToken(3)).toBe("[image 3]");
    const text = (brief: string, ...paths: string[]) => settlePictures(brief, paths.map((path) => ({ path }))).text;
    expect(text("See [image 1] and [image 2].\n  - [image 3] x", "/a", "", "/c")).toBe("See [image 1] and.\n  - [image 2] x");
    expect(text("[image 1] [image 2] ", "", "/b")).toBe("[image 1] ");
    expect(text("[image 1] ", "")).toBe("");
  });

  it("leaves only the pictures the text names and the box has, numbered from 1", () => {
    const [a, b, c] = ["/a", "/b", ""].map((path) => ({ path }));
    expect(settlePictures("See [image 2] and [image 3] now", [a, b, c])).toEqual({ text: "See [image 1] and now", pictures: [b] });
    expect(settlePictures("[image 2] [image 1]", [a, b])).toEqual({ text: "[image 2] [image 1]", pictures: [a, b] });
  });

  it("names the same pictures the field draws, and leaves words that only look like one as typed", () => {
    const [a, b] = [{ path: "/a" }, { path: "/b" }];
    expect(settlePictures("[image 7]", [a])).toEqual({ text: "[image 7]", pictures: [] });
    expect(settlePictures("[image 02] and [image 7]", [a, b])).toEqual({ text: "[image 1] and [image 7]", pictures: [b] });
    expect(settlePictures("`[image 1]` [image 2]", [a, b])).toEqual({ text: "`[image 1]` [image 1]", pictures: [b] });
  });

  it("puts an added picture past the code the caret is in, where it is a picture", () => {
    const put = (text: string, from: number, to = from) => insertPictures(text, from, to, "[image 1] [image 2]").value;
    expect(put("see it", 3)).toBe("see [image 1] [image 2]  it");
    expect(put("see it", 4, 6)).toBe("see [image 1] [image 2] ");
    expect(put("run `ab` now", 6)).toBe("run `ab` [image 1] [image 2]  now");
    expect(put("run `ab` now `c`", 6, 12)).toBe("run `ab` [image 1] [image 2]  now `c`");
    expect(put("a `` b\nnext", 3)).toBe("a `` b [image 1] [image 2] \nnext");
    expect(put("```\na\n```", 5)).toBe("```\na [image 1] [image 2] \n```");
  });

  it("puts a saved picture the text never named at its end", () => {
    expect(placePictures("See [image 1]", 2)).toBe("See [image 1]\n[image 2] ");
    expect(placePictures("", 2)).toBe("[image 1] [image 2] ");
    expect(placePictures("See [image 1]", 1)).toBe("See [image 1]");
  });
});
