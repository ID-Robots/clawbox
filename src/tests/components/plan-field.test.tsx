/**
 * The Create planner's one live text field (TASK-4057): it always looks like
 * the finished page, it can always be typed in, and what it hands on is the
 * Markdown text and nothing else. Real key presses, composed input and a real
 * clipboard are e2e/coding-create-planner.spec.ts's.
 */
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import { planText, planView, selectPlan, setPlan, typePlan } from "@/tests/helpers/plan-field";
import PlanField, { type PlanPicture } from "@/components/coding/PlanField";

const picture = (name: string): PlanPicture => ({ src: `/m/${name}`, name, uploading: false, remove: `Remove ${name}` });

let reported = "";
function Harness({ text = "", pictures = [], onPictures = () => {} }: { text?: string; pictures?: (PlanPicture | null)[]; onPictures?: (files: File[]) => void }) {
  const [open] = useState(text);
  return (
    <PlanField
      ref={null} text={open} label="What should it do?" example="Create invoices from a list." boldText="bold text" italicText="italic text"
      pictures={pictures} uploadingLabel="Uploading" testId="field" onChange={(t) => { reported = t; }} onSubmit={() => {}} onPictures={onPictures}
    />
  );
}

const field = () => screen.getByTestId("field");
/** What a person sees: the lines as drawn, without the signs that are not. */
const seen = () => Array.from(field().querySelectorAll(".cm-line"), (l) => l.textContent);
const drawn = (selector: string) => Array.from(field().querySelectorAll(selector), (el) => el.textContent);
const key = (k: string, init: object = {}) => fireEvent.keyDown(field(), { key: k, ...init });
const paste = (data: Record<string, string>, files: File[] = []) =>
  fireEvent.paste(field(), { clipboardData: { files, types: Object.keys(data), getData: (type: string) => data[type] ?? "" } });

describe("PlanField — it looks finished while it is typed", () => {
  it("draws a heading, a list, bold and italics as they are typed, with none of their signs in sight", () => {
    render(<Harness />);
    typePlan(field(), "## Goal\n- **fast** and _calm_\n1. Каса");
    expect(planText(field())).toBe("## Goal\n- **fast** and _calm_\n1. Каса");
    expect(reported).toBe("## Goal\n- **fast** and _calm_\n1. Каса");
    expect(seen()).toEqual(["Goal", "•fast and calm", "1.Каса"]);
    expect(drawn(".pl-h2")).toEqual(["Goal"]);
    expect(drawn(".pl-strong")).toEqual(["fast"]);
    expect(drawn(".pl-em")).toEqual(["calm"]);
    expect(drawn(".pl-li")).toHaveLength(2);
  });

  it("draws pasted Markdown the same way", () => {
    render(<Harness />);
    paste({ "text/plain": "# Shop\n- [ ] **Invoices**" });
    expect(planText(field())).toBe("# Shop\n- [ ] **Invoices**");
    expect(seen()).toEqual(["Shop", "☐Invoices"]);
    expect(drawn(".pl-h1")).toEqual(["Shop"]);
    expect(drawn(".pl-strong")).toEqual(["Invoices"]);
  });

  it("is one text box a screen reader can name, and shows an example only while it is empty", () => {
    render(<Harness />);
    expect(screen.getByRole("textbox", { name: "What should it do?" })).toBe(field());
    expect(field().textContent).toContain("Create invoices from a list.");
    expect(planText(field())).toBe("");
    typePlan(field(), "a");
    expect(field().textContent).toBe("a");
    key("Backspace");
    expect(planText(field())).toBe("");
    expect(field().textContent).toContain("Create invoices from a list.");
  });
});

describe("PlanField — the clipboard", () => {
  it("turns pasted HTML into clean words: no fonts, colours, scripts or handlers", () => {
    render(<Harness />);
    const ran = vi.fn();
    vi.stubGlobal("pwned", ran);
    paste({
      "text/html": `<html><head><style>p{color:red}</style></head><body>
        <h1 style="font:40px Papyrus" onclick="pwned()">Shop</h1>
        <p><font color="red" face="Papyrus">Send <b>invoices</b></font></p>
        <script>pwned()</script><img src="x" onerror="pwned()">
        <ul><li onmouseover="pwned()">PDF</li></ul><pre>if (a)\n  b()</pre></body></html>`,
    });
    vi.unstubAllGlobals();
    expect(ran).not.toHaveBeenCalled();
    expect(planText(field())).toBe("Shop\nSend invoices\nPDF\nif (a)\n  b()");
    expect(field().querySelector("script, style, font, .pl-picture, h1, [onclick], [onerror], [color]")).toBeNull();
    expect(field().innerHTML).not.toMatch(/pwned|Papyrus|red/);
  });

  it("keeps the cells of a pasted table apart", () => {
    render(<Harness />);
    paste({ "text/html": "<table><tr><th>Name</th><th>Price</th></tr><tr><td>Box</td><td>5</td></tr></table>" });
    expect(planText(field())).toBe("Name Price\nBox 5");
  });

  it("takes the clipboard's own plain words when it has both", () => {
    render(<Harness />);
    paste({ "text/plain": "- plain", "text/html": "<b style='color:red'>styled</b>" });
    expect(planText(field())).toBe("- plain");
  });

  it("hands pasted pictures over instead of typing anything", () => {
    const onPictures = vi.fn();
    render(<Harness text="Like this" onPictures={onPictures} />);
    const file = new File(["png"], "image.png", { type: "image/png" });
    paste({ "text/html": "<img src='https://a.b/c.png'>" }, [file]);
    expect(onPictures).toHaveBeenCalledWith([file]);
    expect(planText(field())).toBe("Like this");
  });
});

describe("PlanField — pictures in the text", () => {
  const images = () => Array.from(field().querySelectorAll(".pl-picture img"), (i) => i.getAttribute("alt"));

  it("draws each where it stands, takes one out from its own button, and an undo brings it back", () => {
    render(<Harness text="Head [image 1] foot [image 2]" pictures={[picture("a.png"), picture("b.png")]} />);
    expect(images()).toEqual(["a.png", "b.png"]);
    expect(seen()[0]).not.toContain("[image");
    fireEvent.click(screen.getByRole("button", { name: "Remove a.png" }));
    expect(images()).toEqual(["b.png"]);
    expect(planText(field())).toBe("Head foot [image 2]");
    key("z", { ctrlKey: true });
    expect(images()).toEqual(["a.png", "b.png"]);
    expect(planText(field())).toBe("Head [image 1] foot [image 2]");
  });

  it("leaves words that only look like a picture as words", () => {
    render(<Harness text="[image 7]" pictures={[picture("a.png")]} />);
    expect(images()).toEqual([]);
    expect(seen()).toEqual(["[image 7]"]);
  });
});

describe("PlanField — the keys keep every style whole", () => {
  const at = (text: string, from: number, to = from) => { setPlan(field(), text); selectPlan(field(), from, to); };

  it("undoes and redoes", () => {
    render(<Harness />);
    setPlan(field(), "one");
    setPlan(field(), "two");
    key("z", { ctrlKey: true });
    expect(planText(field())).toBe("one");
    key("y", { ctrlKey: true });
    expect(planText(field())).toBe("two");
  });

  it("closes a bold again when half of it is deleted, and lets go of one with nothing left", () => {
    render(<Harness />);
    at("a **bold** b", 6, 11);
    key("Backspace");
    expect(planText(field())).toBe("a **bo**b");
    at("**x**", 3);
    key("Backspace");
    expect(planText(field())).toBe("");
  });

  it("keeps a star or an underscore that is all a code holds", () => {
    render(<Harness />);
    for (const text of ["`*`", "`_`", "**`*`**", "_`_`_ and `*`"]) {
      at(text, text.length);
      typePlan(field(), " x");
      expect(planText(field())).toBe(`${text} x`);
    }
    at("`a`", 1, 2);
    typePlan(field(), "*");
    expect(planText(field())).toBe("`*`");
    at("**`a`**", 3, 4);
    typePlan(field(), "*");
    expect(planText(field())).toBe("**`*`**");
    // Really empty: every sign goes, one kind inside another too.
    at("**_x_**", 4);
    key("Backspace");
    expect(planText(field())).toBe("");
    at("**`x`**", 4);
    key("Backspace");
    expect(planText(field())).toBe("");
  });

  it("takes a huge paste with a loose backtick into a bold without stalling", () => {
    render(<Harness text="**ab**" />);
    selectPlan(field(), 3);
    const words = "`" + "x".repeat(100_000);
    const started = performance.now();
    paste({ "text/plain": words });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(planText(field())).toBe(`**a${words}b**`);
  });

  it("takes a list of thousands of lines into a bold without stalling, every item styled", () => {
    render(<Harness text="**ab**" />);
    selectPlan(field(), 3);
    const started = performance.now();
    paste({ "text/plain": `\n${"- x\n".repeat(5_000)}` });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(planText(field())).toBe(`**a**\n${"- **x**\n".repeat(5_000)}**b**`);
  });

  it("splits a bold in two on Enter, and starts a plain line at its end", () => {
    render(<Harness />);
    at("**one two**", 6);
    key("Enter");
    expect(planText(field())).toBe("**one** \n**two**");
    expect(drawn(".pl-strong")).toEqual(["one", "two"]);
    at("**one**", 5);
    key("Enter");
    expect(planText(field())).toBe("**one**\n");
  });

  it.each([["## Goal", 3, {}], ["> **said**", 4, {}], ["- one", 2, { shiftKey: true }], ["## Goal", 3, { shiftKey: true }]])("moves %j down whole on a new line before its first word", (line, caret, init) => {
    render(<Harness />);
    at(line, caret);
    key("Enter", init);
    expect(planText(field())).toBe(`\n${line}`);
    typePlan(field(), "x");
    expect(planText(field())).toBe(`\n${line.slice(0, caret)}x${line.slice(caret)}`);
  });

  it("types on in the same style on the new line of a split run", () => {
    render(<Harness />);
    at("**one two**", 6);
    key("Enter");
    typePlan(field(), "x");
    expect(planText(field())).toBe("**one** \n**xtwo**");
    at("- _**one two**_", 9);
    key("Enter");
    typePlan(field(), "x");
    expect(planText(field())).toBe("- _**one**_ \n- _**xtwo**_");
    // Split before the space: no sign is left standing in sight.
    at("**one two**", 5);
    key("Enter");
    expect(planText(field())).toBe("**one**\n **two**");
    expect(drawn(".pl-strong")).toEqual(["one", "two"]);
  });

  it("styles every line pasted into a bold, but for one with signs of its own", () => {
    render(<Harness text="**ab**" />);
    selectPlan(field(), 3);
    paste({ "text/plain": "X\n- Y y \n\n_w_\nZ" });
    expect(planText(field())).toBe("**aX**\n- **Y y** \n\n_w_\n**Zb**");
    expect(drawn(".pl-strong")).toEqual(["aX", "Y y", "Zb"]);
  });

  it("carries on in bold when typed over the end of one, and puts no sign in front of what is typed", () => {
    render(<Harness />);
    at("a **bcd** ef", 5, 11);
    typePlan(field(), "xy");
    expect(planText(field())).toBe("a **bxy**f");
    at("a **bcd** ef", 0, 5);
    typePlan(field(), "xy");
    expect(planText(field())).toBe("xy**cd** ef");
  });

  it("steps over a sign nobody sees: one arrow, one letter; one Backspace, one letter", () => {
    render(<Harness />);
    at("a**b**c", 1);
    key("ArrowRight");
    key("Backspace");
    expect(planText(field())).toBe("ac");
    at("a **b** c", 7);
    key("Backspace");
    expect(planText(field())).toBe("a  c");
  });

  it("never puts the caret in front of a heading's or an item's sign", () => {
    render(<Harness />);
    at("- one", 0);
    expect(planView(field()).state.selection.main.head).toBe(2);
    typePlan(field(), "x");
    expect(planText(field())).toBe("- xone");
  });

  it("opens with the caret behind the first line's sign, so a heading stays one", () => {
    render(<Harness text="## Goal" />);
    typePlan(field(), "x");
    expect(planText(field())).toBe("## xGoal");
  });

  it("turns an item back into a plain line on Backspace at its start", () => {
    render(<Harness />);
    at("a\n- b", 4);
    key("Backspace");
    expect(planText(field())).toBe("a\nb");
  });
});
