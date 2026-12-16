import { describe, expect, it } from "vitest";
import { render } from "@/tests/helpers/test-utils";
import { renderText } from "@/lib/chat-markdown";

/**
 * Bare URLs in the mascot chat must be clickable.
 *
 * `[label](url)` was already rendered as an anchor, but a PASTED link was not —
 * and pasted is how links actually arrive here: the agent hands over tunnel
 * URLs, PR links and docs as plain text. The owner had to select and copy them
 * by hand.
 *
 * The other half of this is what must NOT become a link. Chat is full of
 * filenames, so `page.tsx` and `config.json` stay text: an address without a
 * scheme is linked only when its host ends in a known web ending (TASK-3424:
 * "create one at myaccount.google.com/apppasswords" was plain text), and a code
 * span only when it holds one address and nothing else.
 */
function draw(text: string) {
  return render(<div data-testid="bubble">{renderText(text)}</div>);
}

function links(container: HTMLElement) {
  return [...container.querySelectorAll("a")].map((a) => ({
    href: a.getAttribute("href"),
    text: a.textContent,
  }));
}

describe("bare URLs in chat text", () => {
  it("links a pasted https URL", () => {
    const { container } = draw("Tunnel is up: https://foo-bar.trycloudflare.com now");
    // The href is the parsed URL's own `href`, so a bare host gains the
    // trailing slash the URL parser normalises it to; the visible text stays
    // exactly what was pasted.
    expect(links(container)).toEqual([
      { href: "https://foo-bar.trycloudflare.com/", text: "https://foo-bar.trycloudflare.com" },
    ]);
    // The surrounding sentence survives — linkifying must not eat text.
    expect(container.textContent).toContain("Tunnel is up:");
    expect(container.textContent).toContain("now");
  });

  it("opens in a new tab without handing the opener over", () => {
    const { container } = draw("see https://example.com");
    const a = container.querySelector("a")!;
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("gives a www host a scheme, since href without one is a relative path", () => {
    const { container } = draw("docs at www.clawbox.com today");
    expect(links(container)).toEqual([
      { href: "https://www.clawbox.com/", text: "www.clawbox.com" },
    ]);
  });

  it("leaves the sentence's full stop out of the link", () => {
    const { container } = draw("Open https://example.com/x.");
    expect(links(container)[0].href).toBe("https://example.com/x");
    expect(container.textContent).toContain("https://example.com/x.");
  });

  it("keeps a balanced bracket that is part of the path", () => {
    const { container } = draw("https://en.wikipedia.org/wiki/Foo_(bar) ok");
    expect(links(container)[0].href).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
  });

  it("does not linkify filenames, which chat is full of", () => {
    const { container } = draw("edit page.tsx and config.json, then run index.js");
    expect(links(container)).toEqual([]);
  });

  it("does not linkify a javascript: URL", () => {
    const { container } = draw("try javascript:alert(1) here");
    expect(links(container)).toEqual([]);
  });

  it("leaves a markdown link alone rather than double-wrapping it", () => {
    const { container } = draw("see [the docs](https://example.com/docs) please");
    expect(links(container)).toEqual([
      { href: "https://example.com/docs", text: "the docs" },
    ]);
  });

  it("does not turn a URL inside a code span with anything else in it into a link", () => {
    const { container } = draw("run `curl https://example.com` first");
    expect(links(container)).toEqual([]);
  });

  it("links each of several URLs in one line", () => {
    const { container } = draw("https://a.example.com and https://b.example.com");
    expect(links(container).map((l) => l.href)).toEqual([
      "https://a.example.com/",
      "https://b.example.com/",
    ]);
  });

  it("leaves a scheme with nothing behind it as text, since the parser refuses it", () => {
    // A bare `https://` followed by a space never matches the pattern (it
    // demands at least one character after the slashes), so the input has to
    // sneak past it: "https://." matches, trimUrlTail hands the full stop back
    // to the sentence, and what is left is `https://` — which the URL parser
    // throws on. That is the catch branch: the sentence must survive untouched
    // rather than gain an empty or broken anchor.
    const { container } = draw("the prefix is https://. and that is all");
    expect(links(container)).toEqual([]);
    expect(container.textContent).toBe("the prefix is https://. and that is all");
  });
});

describe("addresses written without a scheme", () => {
  it.each([
    ["create one at myaccount.google.com/apppasswords.", "https://myaccount.google.com/apppasswords", "myaccount.google.com/apppasswords"],
    ["visit clawbox.com today", "https://clawbox.com/", "clawbox.com"],
    ["read docs.clawbox.com/whats-new/ first", "https://docs.clawbox.com/whats-new/", "docs.clawbox.com/whats-new/"],
    ["open clawbox.local/setup on the LAN", "http://clawbox.local/setup", "clawbox.local/setup"],
    ["merged in github.com/org/repo/pull/12.", "https://github.com/org/repo/pull/12", "github.com/org/repo/pull/12"],
    ["(see example.org/a_(b))", "https://example.org/a_(b)", "example.org/a_(b)"],
    ["at sub.example.co.uk/path now", "https://sub.example.co.uk/path", "sub.example.co.uk/path"],
    ["on example.com:8080/x now", "https://example.com:8080/x", "example.com:8080/x"],
    ["it said “clawbox.com” twice", "https://clawbox.com/", "clawbox.com"],
    ["it said “clawbox.com/setup” twice", "https://clawbox.com/setup", "clawbox.com/setup"],
    ["the docs—clawbox.com/docs", "https://clawbox.com/docs", "clawbox.com/docs"],
    ["on www.printer.local now", "https://www.printer.local/", "www.printer.local"],
  ])("links %j", (input, href, text) => {
    const { container } = draw(input);
    expect(links(container)).toEqual([{ href, text }]);
    // Linkifying never eats or adds text.
    expect(container.textContent).toBe(input);
  });

  it.each([
    "index.js", "page.tsx", "config.json", "README.md", "run.sh", "main.py", "lib.rs",
    "notes.txt", "next.config.js", "package-lock.json", "v4.4.2", "1.2.3", "e.g. this",
    "i.e. that", "Node.js", "me@example.com", "me@sub.example.com", "alex.dev@example.com", "alex.dev+tag@example.com", "сайтclawbox.com", "münchen.de", "zürich.com",
    "src/clawbox.com/x", "~/.clawbox.dev/x", "path:clawbox.com", "done.Next step", "works.It", "src/app/page.tsx",
    "~/.config/app.json", "192.0.2.5", "foo.bar", "console.info", "logger.info(\"x\")", "`console.info`", "javascript:alert(1)",
    "javascript://example.com/%0aalert(1)", "`open clawbox.com/setup now`", "`src/app/page.tsx`",
    "`index.js`",
  ])("does not link %j", (input) => {
    const { container } = draw(`look: ${input} ok`);
    expect(links(container)).toEqual([]);
  });

  it("does not link a host inside a fenced block", () => {
    const { container } = draw("Run:\n```\ncurl clawbox.com/setup\n```\nthen go");
    expect(links(container)).toEqual([]);
  });

  it("links several addresses of every kind in one line", () => {
    const { container } = draw("see clawbox.com, https://a.example.com and www.clawbox.com/x");
    expect(links(container).map((l) => l.href)).toEqual([
      "https://clawbox.com/",
      "https://a.example.com/",
      "https://www.clawbox.com/x",
    ]);
  });
});

describe("a code span that is one address", () => {
  it.each([
    ["`https://docs.clawbox.com`", "https://docs.clawbox.com/", "https://docs.clawbox.com"],
    ["`www.clawbox.com`", "https://www.clawbox.com/", "www.clawbox.com"],
    ["`clawbox.local/setup`", "http://clawbox.local/setup", "clawbox.local/setup"],
  ])("links %s and keeps the code look", (input, href, text) => {
    const { container } = draw(`open ${input} now`);
    expect(links(container)).toEqual([{ href, text }]);
    expect(container.querySelector("a > code")?.textContent).toBe(text);
  });
});

/**
 * `[label](url)` comes from the reply, so its address is untrusted: only an
 * http, https or mailto address, or a relative one (which the browser resolves
 * on this page's own origin), reaches href as written; any other scheme becomes
 * "#", however it is cased or padded. The label is text, never markup.
 */
describe("the address of a markdown link", () => {
  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " javascript:alert(1)",
    "\tjavascript:alert(1)",
    "java\tscript:alert(1)",
    "\u0001javascript:alert(1)",
    "javascript://example.com/%0aalert(1)",
    "data:text/html,<script>alert(1)</script>",
    "DATA:text/html;base64,PHNjcmlwdD4=",
    "vbscript:msgbox(1)",
    "VBScript:msgbox(1)",
    "file:///etc/passwd",
  ])("draws %j as a dead link", (url) => {
    const { container } = draw(`[open](${url})`);
    expect(links(container)).toEqual([{ href: "#", text: "open" }]);
  });

  it.each([
    "https://example.com/a?b#c",
    "http://clawbox.local/setup",
    "HTTPS://EXAMPLE.COM",
    "mailto:owner@example.com",
    "/setup",
    "../files",
    "?tab=2",
    "#top",
  ])("keeps %j as written", (url) => {
    const { container } = draw(`[open](${url})`);
    expect(links(container)).toEqual([{ href: url, text: "open" }]);
  });

  it("draws the label as text, not markup", () => {
    const { container } = draw("[<img src=x onerror=alert(1)>](https://example.com)");
    expect(container.querySelector("img")).toBeNull();
    expect(links(container)).toEqual([{ href: "https://example.com", text: "<img src=x onerror=alert(1)>" }]);
  });
});
