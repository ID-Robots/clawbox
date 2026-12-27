/**
 * The Create planner's pure editing (src/lib/plan-editor.ts): lists that
 * continue and end, indenting, the wraps and the toolbar's bullets, and the
 * `[image N]` tokens that follow the picture strip.
 */
import { describe, expect, it } from "vitest";
import {
  continueList,
  imageToken,
  indentLines,
  insertText,
  renumberImageTokens,
  toggleBullets,
  wrapSelection,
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
  it("wraps a selection, or inserts and selects a placeholder", () => {
    expect(wrapSelection("a b", 2, 3, "**", "**", "x")).toEqual({ value: "a **b**", selectionStart: 4, selectionEnd: 5 });
    expect(wrapSelection("", 0, 0, "_", "_", "text")).toEqual({ value: "_text_", selectionStart: 1, selectionEnd: 5 });
  });

  it("turns lines into bullets, converts another style, and toggles them back off", () => {
    expect(toggleBullets("a\nb", 0, 3).value).toBe("- a\n- b");
    expect(toggleBullets("1. a\n- [ ] b\n## c", 0, 17).value).toBe("- a\n- b\n- c");
    expect(toggleBullets("- a\n- b", 0, 7).value).toBe("a\nb");
    expect(toggleBullets("", 0, 0)).toEqual({ value: "- ", selectionStart: 2, selectionEnd: 2 });
  });

  it("puts inline text at the caret", () => {
    expect(insertText("ab", 1, 1, "X")).toEqual({ value: "aXb", selectionStart: 2, selectionEnd: 2 });
  });
});

describe("image tokens", () => {
  it("removes a picture's tokens and renumbers the later ones, keeping indentation", () => {
    expect(imageToken(3)).toBe("[image 3]");
    expect(renumberImageTokens("See [image 1] and [image 2].\n  - [image 3] x", 2)).toBe("See [image 1] and.\n  - [image 2] x");
    expect(renumberImageTokens("[image 1] [image 2] ", 1)).toBe("[image 1] ");
    expect(renumberImageTokens("[image 1] ", 1)).toBe("");
  });
});
