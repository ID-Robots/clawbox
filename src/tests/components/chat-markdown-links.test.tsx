import { describe, expect, it } from "vitest";
import { render } from "@/tests/helpers/test-utils";
import { HttpsLinksOnly, renderText, renderUserText } from "@/lib/chat-markdown";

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

/**
 * TASK-1614: an https link is a chip. `data-chip` is the short label chat.css
 * draws; the address stays the link's text, so it is what a copied line and the
 * accessible name hold.
 */
describe("link chips", () => {
  const REPO = "https://github.com/acme/widgets";
  const chips = (container: HTMLElement) => [...container.querySelectorAll("a")].map((a) => [a.dataset.chipKind, a.dataset.chip]);

  const CASES: [string, string, string][] = [
    [`${REPO}/pull/1196`, "pull", "#1196"],
    [`${REPO}/pull/1196/files?w=1#diff-1`, "pull", "#1196"],
    [`${REPO}/issues/42`, "issue", "#42"],
    [`${REPO}/issues/42#issuecomment-7`, "issue", "#42"],
    [REPO, "repo", "widgets"],
    [`${REPO}.git`, "repo", "widgets"],
    [`${REPO}/commit/aa5a358d9c0ffee0123456789abcdef012345678`, "commit", "aa5a358"],
    [`${REPO}/issues/new`, "web", "github.com"],
    [`${REPO}/blob/main/README.md`, "web", "github.com"],
    ["https://github.com/login/device", "web", "github.com"],
    ["https://github.com/notifications/subscriptions", "web", "github.com"],
    ["https://github.com.example.com/acme/widgets/pull/1", "web", "github.com.example.com"],
    ["https://github.com@example.com/acme/widgets/pull/1", "web", "example.com"],
    ["https://docs.example.com:8443/a/long/path?q=1", "web", "docs.example.com:8443"],
  ];

  it.each(CASES)("draws %s as a %s chip saying %s", (url, kind, label) => {
    for (const drawn of [renderText(`see ${url} please`), renderUserText(`see ${url} please`)]) {
      const { container, getByRole, unmount } = render(<div>{drawn}</div>);
      const link = getByRole("link", { name: url });
      expect(link).toHaveAttribute("href", url);
      expect(link).toHaveAttribute("title", url);
      expect(chips(container)).toEqual([[kind, label]]);
      expect(container.textContent).toBe(`see ${url} please`);
      unmount();
    }
  });

  it("keeps a markdown link's own words, with its address in the accessible name", () => {
    for (const drawn of [renderText(`see [the fix](${REPO}/pull/7)`), renderUserText(`see [the fix](${REPO}/pull/7)`)]) {
      const { container, getByRole, unmount } = render(<div>{drawn}</div>);
      expect(getByRole("link", { name: `the fix ${REPO}/pull/7` })).toHaveAttribute("href", `${REPO}/pull/7`);
      expect(chips(container)).toEqual([["pull", undefined]]);
      expect(container.textContent).toBe("see the fix");
      unmount();
    }
  });

  it("shortens a markdown link labelled with its own address, never one labelled with another", () => {
    const { container } = draw(`[${REPO}/pull/7](${REPO}/pull/7) [https://a.example.com](https://b.example.com)`);
    expect(chips(container)).toEqual([["pull", "#7"], ["web", undefined]]);
  });

  it("gives no chip to a link that is not https", () => {
    const { container } = draw("[a](http://example.com) [b](mailto:owner@example.com) [c](/setup) [d](javascript:alert(1)) http://clawbox.local/setup");
    expect(container.querySelectorAll("a").length).toBe(5);
    expect(container.querySelector("[data-chip-kind]")).toBeNull();
  });

  it("links nothing the https-only gate refuses", () => {
    const text = "http://example.com/x [y](http://example.com/y) javascript:alert(1)";
    const { container } = render(<HttpsLinksOnly.Provider value={true}>{renderText(text)}</HttpsLinksOnly.Provider>);
    expect(links(container)).toEqual([]);
    expect(container.textContent).toBe("http://example.com/x y javascript:alert(1)");
  });

  it("leaves a card key as text", () => {
    const { container } = render(<div>{renderText("TASK-123 is done")}{renderUserText("TASK-123 is done")}</div>);
    expect(links(container)).toEqual([]);
    expect(container.textContent).toBe("TASK-123 is doneTASK-123 is done");
  });

  it.each([
    "http://example.com/x and clawbox.local/setup",
    "[open](http://example.com) [open](javascript:alert(1)) javascript:alert(1)",
    "run `curl https://example.com/x`",
    "```\ncurl https://example.com/x\n```",
    "~~~\ncurl https://example.com/x\n~~~",
    "````\n```\ncurl https://example.com/x\n```\nhttps://example.com/y\n````",
    "```\na\n```~\nhttps://example.com/x\n```",
    "~~~\na\n~~~`\nhttps://example.com/x\n~~~",
    "``echo `https://example.com` ``",
    "````a ``` https://example.com/x````",
    "**bold** # no heading\n- no list",
  ])("draws the user's %j as typed, with no link", (text) => {
    const { container } = render(<div>{renderUserText(text)}</div>);
    expect(links(container)).toEqual([]);
    expect(container.textContent).toBe(text);
  });

  it("links an address after the user's closed code", () => {
    const { container } = render(<div>{renderUserText("```a``` https://a.example.com\n~~~\nb\n~~~~\nhttps://b.example.com ``c ` d`` https://c.example.com")}</div>);
    expect(links(container).map((a) => a.text)).toEqual(["https://a.example.com", "https://b.example.com", "https://c.example.com"]);
  });

  it("keeps a bracket of the address inside the user's markdown link", () => {
    const { container } = render(<div>{renderUserText("([Foo](https://example.org/Foo_(bar)))")}</div>);
    expect(links(container)).toEqual([{ href: "https://example.org/Foo_(bar)", text: "Foo" }]);
    expect(container.textContent).toBe("(Foo)");
  });
});
