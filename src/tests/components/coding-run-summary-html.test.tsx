/**
 * HTML inside a run's summary (TASK-3661).
 *
 * Runs quote review comments, and a CodeRabbit comment is Markdown full of
 * HTML. The summary printed every tag but `<details>` as text; it now draws an
 * allow-list of them as elements — and still never hands the text to
 * `innerHTML`, which the hostile lines at the end of the sample pin.
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@/tests/helpers/test-utils";
import CodingRunSummary from "@/components/CodingRunSummary";
import { HttpsLinksOnly } from "@/lib/chat-markdown";

/** A CodeRabbit review comment as a run quotes it, with a few hostile tags after it. */
const SAMPLE = `## Review round 2

CodeRabbit's comment on the PR, quoted:

<!-- coderabbit-ai-generated:v1 -->

**<picture><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/amber-16.svg" width="16" height="16" align="absmiddle" alt=""></picture> Minor** · **Functional Correctness** · **Quick win**

<dl><dd>

<details>
<summary><b>src/lib/example.ts</b>&nbsp;&nbsp;<sub><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/severity-badges/minor-dark.svg"><img width="47" height="16" alt="Minor" src="https://storage.googleapis.com/coderabbit_public_assets/severity-badges/minor-light.svg"></picture></sub> · 5</summary>

<h6>Guard the empty list</h6>

\`items[0]\` is read before the length check, so an empty list throws &mdash; see <a href="https://docs.coderabbit.ai/guides">the guide</a>.

\`\`\`diff
- const first = items[0];
+ const first = items.length ? items[0] : null;
\`\`\`

</details>

</dd></dl>

<details>
<summary>✨ Finishing touches</summary>

- [ ] <!-- {"checkboxId": "7962f53c-55bc-4827-bfbf-6a18da830691"} --> Ask CodeRabbit to generate docstrings
- [ ] <!-- {"checkboxId": "f47ac10b-58cc-4372-a567-0e02b2c3d479", "radioGroupId": "utg-output-choice-group"} --> Ask CodeRabbit to write unit tests

</details>

<script>alert("x")</script><img src="x" onerror="alert(1)" alt="bad"> <a href="javascript:alert(1)">click</a> <img src="data:image/png;base64,AAAA" alt="inline"> <p style="color:red" onclick="steal()">styled</p>

<!-- This is an auto-generated comment by CodeRabbit -->
`;

function summary() {
  render(<CodingRunSummary runId="run-1" report={null} summary={SAMPLE} live={false} />);
  return screen.getByTestId("coding-agent-summary");
}

describe("a run summary quoting a CodeRabbit comment", () => {
  it("hides the comments and leaves no tag as text", () => {
    const box = summary();
    const text = box.textContent ?? "";
    expect(text).not.toContain("coderabbit-ai-generated");
    expect(text).not.toContain("checkboxId");
    expect(text).not.toContain("auto-generated comment");
    expect(text).not.toMatch(/<\/?[a-z][^>]*>/i);
    expect(text).not.toContain("&nbsp;");
    expect(text).not.toContain("&mdash;");
    expect(text).toContain("src/lib/example.ts\u00a0\u00a0");
    expect(text).toContain("throws — see the guide.");
    expect(text).toContain("Ask CodeRabbit to generate docstrings");
  });

  it("draws the folds, the indent, the heading and the badge", () => {
    const box = summary();
    const folds = box.querySelectorAll("details");
    expect(folds).toHaveLength(2);
    expect(folds[0].open).toBe(false);
    expect(box.querySelector("dl > dd > details")).toBe(folds[0]);
    expect(folds[0].querySelector("summary b, summary strong")?.textContent).toBe("src/lib/example.ts");
    expect(folds[1].querySelector("summary")?.textContent).toBe("✨ Finishing touches");
    expect(box.querySelector("h6")?.textContent).toBe("Guard the empty list");

    // The badge is its alt text, never an image: nothing is fetched from its host.
    const badge = folds[0].querySelector("summary sub span");
    expect(badge?.textContent).toBe("Minor");
    expect(box.querySelector("img, source, picture")).toBeNull();
    expect(box.innerHTML).not.toContain("storage.googleapis.com");
  });

  it("draws no image for any host, only its alt text", () => {
    render(
      <CodingRunSummary
        runId="run-1"
        report={null}
        summary={'<img src="https://example.org/a.png" alt="A"> <img src="http://example.com/b.png" alt="B"> <img src="//cdn.example.net/c.png" alt="C"> <img src="https://example.org/d.png" alt=""> <img src="https://example.org/e.png">'}
        live={false}
      />,
    );
    const box = screen.getByTestId("coding-agent-summary");
    expect(box.querySelector("img")).toBeNull();
    expect(box.innerHTML).not.toContain("example.");
    expect(["A", "B", "C"].map((alt) => screen.getByText(alt).tagName)).toEqual(["SPAN", "SPAN", "SPAN"]);
    expect(box.textContent?.trim()).toBe("A B C");
  });

  it("sends an HTML link through the https-only gate, like a Markdown link", () => {
    render(
      <HttpsLinksOnly.Provider value={true}>
        <CodingRunSummary
          runId="run-1"
          report={null}
          summary={'<a href="http://example.com/plain">plain</a> and <a href="https://example.com/secure">secure</a>'}
          live={false}
        />
      </HttpsLinksOnly.Provider>,
    );
    const box = screen.getByTestId("coding-agent-summary");
    // The http link is its words only; the https one stays a link.
    expect(box.textContent).toBe("plain and secure");
    expect(box.innerHTML).not.toContain("http://example.com");
    const links = box.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveTextContent("secure");
    expect(links[0]).toHaveAttribute("href", "https://example.com/secure");
  });

  it("keeps the Markdown around and inside the tags", () => {
    const box = summary();
    expect(box.querySelector("h2")?.textContent).toBe("Review round 2");
    expect([...box.querySelectorAll("strong")].map((el) => el.textContent?.trim())).toEqual(
      expect.arrayContaining(["Minor", "Functional Correctness", "Quick win"]),
    );
    expect(box.querySelector("details code")?.textContent).toBe("items[0]");
    expect(box.querySelector("details pre")?.textContent).toContain("+ const first = items.length ? items[0] : null;");
    const guide = screen.getByText("the guide").closest("a");
    expect(guide).toHaveAttribute("href", "https://docs.coderabbit.ai/guides");
    expect(guide).toHaveAttribute("target", "_blank");
    expect(guide).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("keeps placeholders in prose as words, and ends an unclosed tag at a blank line", () => {
    render(
      <CodingRunSummary
        runId="run-1"
        report={null}
        summary={"Run `nano-board rebuild` with <serial>, then --add-label <label>. <button type=\"submit\">Merge</button>\n\nA <b>bold start\n\n## Next steps\n- one"}
        live={false}
      />,
    );
    const box = screen.getByTestId("coding-agent-summary");
    expect(box.textContent).toContain("with <serial>, then --add-label <label>. Merge");
    expect(box.querySelector("button")).toBeNull();
    expect(box.querySelector("h2")?.textContent).toBe("Next steps");
    expect(box.querySelector("strong")?.textContent).toBe("bold start\n");
  });

  it("strips scripts, event handlers, styles and javascript:/data: URLs", () => {
    const box = summary();
    expect(box.querySelector("script")).toBeNull();
    expect(box.textContent).not.toContain("alert");
    expect(box.innerHTML).not.toMatch(/onerror|onclick|javascript:|data:|style=/i);
    // What is left of them is their words.
    expect(screen.getByText("click").tagName).toBe("SPAN");
    expect(screen.getByText("bad").tagName).toBe("SPAN");
    expect(screen.getByText("inline").tagName).toBe("SPAN");
    expect(screen.getByText("styled")).not.toHaveAttribute("style");
    expect(box.querySelectorAll("img")).toHaveLength(0);
  });
});

describe("a run summary's HTML, edge cases", () => {
  function drawn(text: string) {
    const { container } = render(<CodingRunSummary runId="run-1" report={null} summary={text} live={false} />);
    return container.querySelector<HTMLElement>('[data-testid="coding-agent-summary"]')!;
  }

  it("ends the open cell, row and section when a new table section starts", () => {
    const box = drawn("<table><thead><tr><th>Title<tbody><tr><td>Value</table>");
    expect(box.querySelector("thead th")?.textContent).toBe("Title");
    expect(box.querySelector("tbody td")?.textContent).toBe("Value");
  });

  it("keeps a triple-backtick span on one line as one code block", () => {
    const box = drawn("Example: ```x``` done");
    expect(box.querySelector("pre")?.textContent).toBe("x");
    expect(box.querySelector("pre code")).toBeNull();
    expect(box.textContent).not.toContain("`");
  });

  it("does not count a closing tag in code as closing a prose placeholder", () => {
    expect(drawn("Use <label>; the closing tag is `</label>`.").textContent).toBe("Use <label>; the closing tag is </label>.");
    // A pair written as HTML is still HTML.
    expect(drawn("A <label>Name</label> pair.").textContent).toBe("A Name pair.");
  });

  it("leaves the line as it was when a closing block tag matches nothing", () => {
    const box = drawn("Intro</div> ~~~\n<b>bold</b>\n~~~");
    expect(box.querySelector("strong")?.textContent).toBe("bold");
  });

  it("drops a dropped element whole when it nests one of its own kind", () => {
    expect(drawn("<template><template>Inner</template>Hidden</template>Visible").textContent).toBe("Visible");
  });

  it("does not balance a dropped element on a closing tag inside a comment", () => {
    expect(drawn("<template><template><!-- </template> -->Inner</template>Hidden</template>Visible").textContent).toBe("Visible");
  });

  it("does not count a closing tag in a fence that a comment opener sits in", () => {
    const box = drawn("Use <label>.\n```\n<!--\n```\n-->\n```\n</label>\n```");
    expect(box.textContent).toContain("Use <label>.");
  });

  it("keeps placeholder-prone tag names in prose as words, and real HTML as HTML", () => {
    expect(drawn("cp <source> <dest>").textContent).toBe("cp <source> <dest>");
    expect(drawn("git push origin <main>").textContent).toBe("git push origin <main>");
    expect(drawn("the <header> component").textContent).toBe("the <header> component");
    const prose = drawn("returns <code> on failure, then **bold**");
    expect(prose.textContent).toBe("returns <code> on failure, then bold");
    expect(prose.querySelector("code")).toBeNull();
    expect(prose.querySelector("strong")?.textContent).toBe("bold");
    const html = drawn('<code>x</code> <a href="https://example.com/">y</a> <p>z</p> <details><summary>S</summary>body</details>');
    expect(html.querySelector("code")?.textContent).toBe("x");
    expect(html.querySelector("a")).toHaveAttribute("href", "https://example.com/");
    expect(html.querySelector("details > summary")?.textContent).toBe("S");
    expect(html.textContent).not.toMatch(/<\/?[a-z]/i);
  });

  it("puts no link inside a Markdown link's label, and keeps a lone URL code span a link", () => {
    const box = drawn("See [`https://x.dev/a`](https://y.dev/b) and `https://x.dev/c`.");
    expect([...box.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://y.dev/b", "https://x.dev/c"]);
    expect(box.querySelector("a a")).toBeNull();
    expect(box.querySelector("a code")?.textContent).toBe("https://x.dev/a");
  });

  it("names a Markdown link with HTML in its label by its words, not by the renderer's placeholders", () => {
    const box = drawn("[the <b>fix</b>](https://example.com/x)");
    expect(box.querySelector("a")).not.toHaveAttribute("aria-label");
    expect(box.querySelector("a")?.textContent).toBe("the fix");
  });

  it("draws Markdown in an HTML link's words, without a link inside it", () => {
    const box = drawn('<a href="https://example.com/">**Setup**</a> or <a href="https://example.com/x">https://example.com/x</a>');
    expect(box.querySelector("a strong")?.textContent).toBe("Setup");
    expect(box.textContent).not.toContain("**");
    expect(box.querySelectorAll("a")).toHaveLength(2);
    expect(box.querySelector("a a")).toBeNull();
  });
});
