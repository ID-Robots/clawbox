/**
 * HTML inside a run's summary (TASK-3661).
 *
 * Runs quote review comments, and a CodeRabbit comment is Markdown full of
 * HTML. The summary printed every tag but `<details>` as text; it now draws an
 * allow-list of them as elements — and still never hands the text to
 * `innerHTML`, which the hostile lines at the end of the sample pin.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import CodingRunSummary from "@/components/CodingRunSummary";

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

    // The picture is drawn as its img; the dark-mode source is not drawn.
    const badge = screen.getByAltText("Minor");
    expect(badge.tagName).toBe("IMG");
    expect(badge.closest("sub")).not.toBeNull();
    expect(badge).toHaveAttribute("src", "https://storage.googleapis.com/coderabbit_public_assets/severity-badges/minor-light.svg");
    expect(badge).toHaveAttribute("width", "47");
    expect(badge).toHaveAttribute("height", "16");
    expect(badge).not.toHaveAttribute("align");
    expect(box.querySelector("source, picture")).toBeNull();

    // A badge the page may not load leaves its alt text in its place.
    fireEvent.error(badge);
    expect(screen.queryByAltText("Minor")).toBeNull();
    expect(folds[0].querySelector("summary sub")?.textContent).toBe("Minor");
  });

  it("keeps the Markdown around and inside the tags", () => {
    const box = summary();
    expect(box.querySelector("h2")?.textContent).toBe("Review round 2");
    expect([...box.querySelectorAll("strong")].map((el) => el.textContent?.trim())).toEqual(
      expect.arrayContaining(["Minor", "Functional Correctness", "Quick win"]),
    );
    expect(box.querySelector("details code")?.textContent).toBe("items[0]");
    expect(box.querySelector("details pre")?.textContent).toContain("+ const first = items.length ? items[0] : null;");
    const guide = screen.getByText("the guide");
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
    expect(box.querySelectorAll("img")).toHaveLength(2);
  });
});
