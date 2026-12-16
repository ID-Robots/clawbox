/**
 * @vitest-environment node
 *
 * The owner's proof on a project app's own requests (scripts/app-proxy-token.js)
 * and the rewrite that keeps a window's requests under it (src/lib/app-proxy.ts).
 */
import { describe, expect, it } from "vitest";
import { APP_TOKEN_TTL_S, mintAppToken, splitAppTokenPath, verifyAppToken } from "../../../scripts/app-proxy-token.js";
import { isAppRewritableType, isFlightType, rewriteAppBase, rewriteAppBaseStream, rewriteAppHeader, rewriteFlightStream, rewriteInlineFlightStream } from "@/lib/app-proxy";

const SECRET = "unit-secret";
const NOW = 1_800_000_000_000;
const facts = (extra: Partial<Parameters<typeof verifyAppToken>[1]> = {}) => ({
  secret: SECRET, appId: "notes", sessionGen: 2, owner: "clawbox", users: new Map([["alice", "0123456789abcdef"]]), now: NOW, ...extra,
});

describe("the app token", () => {
  it("speaks for the session that minted it, for that app, until the earlier of its own cap and the session's end", () => {
    const nowS = NOW / 1000;
    const owner = mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: nowS + 86_400 * 30, gen: 2 }, now: NOW });
    expect(verifyAppToken(owner, facts())).toEqual({ username: "clawbox", isOwner: true, exp: Math.floor((nowS + APP_TOKEN_TTL_S) / 3600) * 3600 });
    expect(verifyAppToken(owner, facts({ now: NOW + (APP_TOKEN_TTL_S - 3600) * 1000 }))).not.toBeNull();
    expect(verifyAppToken(owner, facts({ now: NOW + APP_TOKEN_TTL_S * 1000 }))).toBeNull();
    // Opened again within the hour: the same address, so the browser's cache of the app's files still applies.
    expect(mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: nowS + 86_400 * 30 }, now: NOW + 1000 })).toBe(owner);
    const short = mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: nowS + 60 }, now: NOW });
    expect(verifyAppToken(short, facts({ now: NOW + 61_000 }))).toBeNull();

    const alice = mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: nowS + 600, u: "alice", sv: "0123456789abcdef" }, now: NOW });
    expect(verifyAppToken(alice, facts())).toEqual({ username: "alice", isOwner: false, exp: nowS + 600 });
    // A reset or removed user's token dies with their sessions.
    expect(verifyAppToken(alice, facts({ users: new Map([["alice", "fedcba9876543210"]]) }))).toBeNull();
    expect(verifyAppToken(alice, facts({ users: new Map() }))).toBeNull();
  });

  it("is refused for another app, after a password change, without the secret, edited or malformed", () => {
    const t = mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: NOW / 1000 + 600 }, now: NOW });
    expect(verifyAppToken(t, facts({ appId: "other" }))).toBeNull();
    expect(verifyAppToken(t, facts({ sessionGen: 3 }))).toBeNull();
    expect(verifyAppToken(t, facts({ secret: "" }))).toBeNull();
    expect(verifyAppToken(t, facts({ secret: "another-secret" }))).toBeNull();
    const [, sig] = t.split(".");
    expect(verifyAppToken(`${Buffer.from(JSON.stringify({ a: "notes", exp: NOW / 1000 + 9e6, gen: 2 })).toString("base64url")}.${sig}`, facts())).toBeNull();
    for (const junk of ["", ".", "abc", `${t}x`, t.replace(".", "..")]) expect(verifyAppToken(junk, facts()), junk).toBeNull();
  });

  it("is found in a window's path, and nowhere else", () => {
    expect(splitAppTokenPath("/apps/notes/~s/abc.def/api/x")).toEqual({ id: "notes", token: "abc.def", rest: "/api/x" });
    expect(splitAppTokenPath("/apps/notes/~s/abc.def")).toEqual({ id: "notes", token: "abc.def", rest: "" });
    expect(splitAppTokenPath("/apps/notes/~s/")).toEqual({ id: "notes", token: "", rest: "" });
    for (const p of ["/apps/notes/api/~s/abc", "/apps/no.tes/~s/abc", "/setup-api/~s/abc", "/apps/notes"]) expect(splitAppTokenPath(p), p).toBeNull();
  });
});

async function streamed(chunks: string[], appId: string, token: string, host?: string, rewrite = rewriteAppBaseStream): Promise<string> {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(rewrite(body, appId, token, host)).text();
}

describe("the window's rewrite", () => {
  const T = "tok.sig";
  const SOURCE = 'import"/apps/notes/a.js";const base="/apps/notes",x=\'/apps/notes?x\',y=`/apps/notes#h`;/apps/notes2/;/apps/notes.json;/apps/notes/~s/old/;é/apps/notes';
  const EXPECTED = `import"/apps/notes/~s/${T}/a.js";const base="/apps/notes/~s/${T}",x='/apps/notes/~s/${T}?x',y=\`/apps/notes/~s/${T}#h\`;/apps/notes2/;/apps/notes.json;/apps/notes/~s/old/;é/apps/notes/~s/${T}`;

  it("rewrites the app's own base path, whole segments only, and never twice", () => {
    expect(rewriteAppBase(SOURCE, "notes", T)).toBe(EXPECTED);
  });

  it("gives the same answer however the body is split into chunks", async () => {
    for (let i = 0; i <= SOURCE.length; i++) {
      for (const j of [i, Math.min(SOURCE.length, i + 3), Math.min(SOURCE.length, i + 11)]) {
        expect(await streamed([SOURCE.slice(0, i), SOURCE.slice(i, j), SOURCE.slice(j)], "notes", T), `${i}/${j}`).toBe(EXPECTED);
      }
    }
    // A UTF-8 character split across chunks, and a byte-order mark, come through intact.
    const bytes = new TextEncoder().encode("﻿é/apps/notes/");
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes.slice(0, 4)); c.enqueue(bytes.slice(4)); c.close(); } });
    expect(new Uint8Array(await new Response(rewriteAppBaseStream(body, "notes", T)).arrayBuffer())).toEqual(new TextEncoder().encode(`﻿é/apps/notes/~s/${T}/`));
  });

  it("holds nothing back that cannot be the start of a reference, so a stream keeps streaming", async () => {
    const encoder = new TextEncoder();
    let push!: (s: string) => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { push = (s) => c.enqueue(encoder.encode(s)); } });
    const reader = rewriteAppBaseStream(body, "notes", T).getReader();
    push("data: 1\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n");
    push("data: /apps/notes/x\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(`data: /apps/notes/~s/${T}/x\n\n`);
    void reader.cancel();
  });

  it("touches the app's markup and code, never its data", () => {
    for (const t of ["text/html", "text/html; charset=iso-8859-1", "text/css", "text/javascript", "application/javascript", "application/manifest+json", "text/x-component", "image/svg+xml"]) {
      expect(isAppRewritableType(t), t).toBe(true);
    }
    for (const t of [null, "", "application/json", "text/plain", "text/event-stream", "text/csv", "image/png", "application/octet-stream", "font/woff2", "application/wasm", "video/mp4"]) {
      expect(isAppRewritableType(t), String(t)).toBe(false);
    }
  });

  it("leaves every other byte as it was, whatever the encoding", async () => {
    const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x20, ...new TextEncoder().encode("/apps/notes/x"), 0xff]);
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(latin1.slice(0, 6)); c.enqueue(latin1.slice(6)); c.close(); } });
    expect(new Uint8Array(await new Response(rewriteAppBaseStream(body, "notes", T)).arrayBuffer())).toEqual(
      Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x20, ...new TextEncoder().encode(`/apps/notes/~s/${T}/x`), 0xff]),
    );
  });

  it("never puts the token into another site's URL: only a path, or a URL on the box's own host", async () => {
    const HOST = "http://box.local";
    const kept = [
      '<img src="https://cdn.example/apps/notes/icon.svg">',
      '<img src="https://cdn.example/x/apps/notes/icon.svg">',
      '<img src="//cdn.example/apps/notes/icon.svg">',
      '<a href="https://auth.example/login?next=/apps/notes/cb">',
      '<img src="http://box.local.evil.example/apps/notes/a.png">',
      '<img src="http://box.local@evil.example/apps/notes/a.png">',
      '<img src="http://box.local:8080/apps/notes/a.png">',
      '<img src="https:\\\\evil.example/apps/notes/a.png">',
      '<img src="https:evil.example/apps/notes/a.png">',
      ".a{background:url(https://cdn.example/apps/notes/bg.png)}",
      "<https://cdn.example/apps/notes/a.css>; rel=preload",
      "https://cdn.example/apps/notes/cb",
      "<img src=//cdn.example/apps/notes/a.png>",
      '"//apps/notes/x"',
      '<a href="HTTPS://Box.Local/apps/notes">',
      // A path after another site's URL with nothing a URL cannot hold between: in doubt, not the box's.
      ".a{background:url(https://cdn.example/a.png),url(/apps/notes/b.png)}",
      '<img srcset="https://cdn.example/a.png 1x, /apps/notes/b.png 2x">',
    ];
    for (const text of kept) {
      expect(rewriteAppBase(text, "notes", T, HOST), text).toBe(text);
      // Whatever chunk the URL's start arrived in.
      for (let i = 0; i <= text.length; i += 3) expect(await streamed([text.slice(0, i), text.slice(i)], "notes", T, HOST), `${text} @${i}`).toBe(text);
    }
    const own: [string, string][] = [
      ['<a href="http://box.local/apps/notes/x">', `<a href="http://box.local/apps/notes/~s/${T}/x">`],
      ['<a href="HTTP://Box.Local/apps/notes">', `<a href="HTTP://Box.Local/apps/notes/~s/${T}">`],
      ['<a href="//box.local/apps/notes/x">', `<a href="//box.local/apps/notes/~s/${T}/x">`],
      ['<a href="https://cdn.example/a.png" data-b="/apps/notes/b">', `<a href="https://cdn.example/a.png" data-b="/apps/notes/~s/${T}/b">`],
      [".a{background:url(/apps/notes/b.png)}", `.a{background:url(/apps/notes/~s/${T}/b.png)}`],
      ['<img srcset="/apps/notes/a.png 1x, /apps/notes/b.png 2x">', `<img srcset="/apps/notes/~s/${T}/a.png 1x, /apps/notes/~s/${T}/b.png 2x">`],
      ["<a href=/apps/notes/x>", `<a href=/apps/notes/~s/${T}/x>`],
      ['self.__next_f.push([1,"0:{\\"href\\":\\"/apps/notes/a.css\\"}"])', `self.__next_f.push([1,"0:{\\"href\\":\\"/apps/notes/~s/${T}/a.css\\"}"])`],
      ["/apps/notes//apps/notes/", `/apps/notes/~s/${T}//apps/notes/~s/${T}/`],
      ["/apps/notes/login", `/apps/notes/~s/${T}/login`],
      ["</apps/notes/a.css>; rel=preload", `</apps/notes/~s/${T}/a.css>; rel=preload`],
    ];
    for (const [text, expected] of own) {
      expect(rewriteAppBase(text, "notes", T, HOST), text).toBe(expected);
      for (let i = 0; i <= text.length; i += 3) expect(await streamed([text.slice(0, i), text.slice(i)], "notes", T, HOST), `${text} @${i}`).toBe(expected);
    }
    // No host to compare with: no absolute URL is the box's.
    expect(rewriteAppBase('<a href="http://box.local/apps/notes/x">', "notes", T)).toBe('<a href="http://box.local/apps/notes/x">');
  });

  it("decides on the whole URL a reference is part of, and on the box's scheme too", async () => {
    // A character a URL can hold right before the path is not where the URL starts.
    const kept = [
      '<img src="https://cdn.example/(/apps/notes/icon.svg">',
      "<img src=\"https://cdn.example/'/apps/notes/icon.svg\">",
      '<img src="https://cdn.example/ /apps/notes/icon.svg">',
      '<img src="https://cdn.example/x\n/apps/notes/icon.svg">',
      '<img src="https://cdn.example/a,/apps/notes/icon.svg">',
      '<img src="https://cdn.example/?a=/apps/notes/icon.svg">',
      '<img src="https://cdn.example/`/apps/notes/icon.svg">',
      '{"src":"https://cdn.example/\\"/apps/notes/icon.svg"}',
      "<https://cdn.example/(/apps/notes/a.css>; rel=preload",
      "https://cdn.example/(/apps/notes/cb",
      // The box's host on another scheme than the box's own.
      '<img src="http://box.local/apps/notes/a.png">',
      "http://box.local/apps/notes/cb",
    ];
    for (const text of kept) {
      expect(rewriteAppBase(text, "notes", T, "https://box.local"), text).toBe(text);
      for (let i = 0; i <= text.length; i += 3) expect(await streamed([text.slice(0, i), text.slice(i)], "notes", T, "https://box.local"), `${text} @${i}`).toBe(text);
    }
    expect(rewriteAppBase('<img src="https://box.local/apps/notes/a.png">', "notes", T, "https://box.local")).toBe(`<img src="https://box.local/apps/notes/~s/${T}/a.png">`);
    expect(rewriteAppBase('<img src="//box.local/apps/notes/a.png">', "notes", T, "https://box.local")).toBe(`<img src="//box.local/apps/notes/~s/${T}/a.png">`);
  });

  const markup = (body: ReadableStream<Uint8Array>, appId: string, token: string, origin?: string) => rewriteAppBaseStream(body, appId, token, origin, "markup");
  const css = (body: ReadableStream<Uint8Array>, appId: string, token: string, origin?: string) => rewriteAppBaseStream(body, appId, token, origin, "css");
  /** The body whole, and split in two at every character. */
  async function everySplit(text: string, rewrite: typeof markup, expected: string, host = "http://box.local") {
    expect(await streamed([text], "notes", T, host, rewrite), `${text} whole`).toBe(expected);
    for (let i = 1; i < text.length; i++) expect(await streamed([text.slice(0, i), text.slice(i)], "notes", T, host, rewrite), `${text} @${i}`).toBe(expected);
  }

  it("parses a page, a stylesheet and a header for where a URL starts: a quote or `>` inside another site's URL starts none", async () => {
    const tok = (s: string) => s.replace(/\/apps\/notes(?=[/"'\s>)])/g, `/apps/notes/~s/${T}`);
    // A: a `>`, B: a quote, each inside another site's URL right before the box's path.
    const pages = [
      "<a href=\"https://cdn.example/>/apps/notes/x\">",
      "<img src='https://cdn.example/\"/apps/notes/x.png'>",
      "<img src=\"https://cdn.example/'/apps/notes/x.png\">",
      "<img src=https://cdn.example/\"/apps/notes/x.png>",
      // A character reference this does not decode, a tab the URL drops: in doubt, not the box's.
      "<img src=\"&#47;&#47;cdn.example/apps/notes/a.png\"><img src=\"ht\ttps:cdn.example/apps/notes/b.png\">",
    ];
    for (const page of pages) await everySplit(page, markup, page);
    for (const sheet of [".a{background:url('https://cdn.example/\"/apps/notes/x.png')}", ".a{background:url(https://cdn.example/>/apps/notes/x.png)}", ".a{background:url(\\2f\\2f cdn.example/apps/notes/x.png)}"]) {
      await everySplit(sheet, css, sheet);
    }
    for (const [name, value] of [["Location", "https://cdn.example/>/apps/notes/x"], ["Location", "https://cdn.example/\"/apps/notes/x"], ["Link", "<https://cdn.example/>/apps/notes/x>; rel=preload"], ["Link", "<https://cdn.example/a.css>; title=\"</apps/notes/b>\""]]) {
      expect(rewriteAppHeader(name, value, "notes", T, "http://box.local"), value).toBe(value);
    }
    // The box's own, wherever the attribute's quote is.
    const own = "<a href='/apps/notes/x' title=\"a>b\"><img src=/apps/notes/y.png><div style=\"background-image:url(&quot;/apps/notes/z.png&quot;)\"></div>";
    await everySplit(own, markup, tok(own));
    expect(rewriteAppHeader("Location", "/apps/notes/login", "notes", T)).toBe(`/apps/notes/~s/${T}/login`);
    expect(rewriteAppHeader("location", "http://box.local/apps/notes/login", "notes", T, "http://box.local")).toBe(`http://box.local/apps/notes/~s/${T}/login`);
  });

  it("reads a style attribute as the browser decodes it: a quote written as a character reference opens one string, another site's", async () => {
    const T2 = `/apps/notes/~s/${T}`;
    // One string URL on cdn.example once `&quot;` is decoded, not url(…),url(/apps/notes/…).
    const theirs = ['<div style="background:url(&quot;https://cdn.example/a),url(/apps/notes/z)&quot;)"></div>', '<div style="background:url(&#x27;//cdn.example/a),url(/apps/notes/z)&#x27;)"></div>'];
    for (const page of theirs) await everySplit(page, markup, page);
    const own = '<div style="background-image:url(&quot;/apps/notes/z&quot;)"></div><div style="background:url(/apps/notes/z)"></div>';
    await everySplit(own, markup, own.replaceAll("/apps/notes/z", `${T2}/z`));
  });

  const xml = (body: ReadableStream<Uint8Array>, appId: string, token: string, origin?: string) => rewriteAppBaseStream(body, appId, token, origin, "xml");

  it("reads an XML document's `<title/>`, `<style/>` as closed: what follows is markup, not their text", async () => {
    const T2 = `/apps/notes/~s/${T}`;
    // Read as `<style/>`'s CSS, a comment from `<desc>` would end inside cdn.example's URL and the `"` there start a string.
    const theirs = `<svg xmlns="http://www.w3.org/2000/svg"><style/><desc>/*</desc><image href='https://cdn.example/*/"/apps/notes/z'/></svg>`;
    await everySplit(theirs, xml, theirs);
    const own = '<svg xmlns="http://www.w3.org/2000/svg"><title/><image href="/apps/notes/a.png"/></svg>';
    await everySplit(own, xml, own.replace("/apps/notes/a.png", `${T2}/a.png`));
    // An HTML page's `<title/>` is still raw text to its end tag.
    await everySplit('<title/><a href="/apps/notes/x"></title>', markup, '<title/><a href="/apps/notes/x"></title>');
  });

  it("leaves an SVG `<style>` or `<script>` alone after a character reference or markup in it: the browser decodes those there", async () => {
    const T2 = `/apps/notes/~s/${T}`;
    const theirs = [
      "<svg><style>.a{background:url(&quot;https://cdn.example/a),url(/apps/notes/z)&quot;)}</style></svg>",
      '<svg><script>fetch("&#47;/cdn.example/apps/notes/z")</script></svg>',
      // Still in the <svg>: the browser ignores a `</svg>` in its <foreignObject>'s <div>, and one inside `<title/>`'s would-be text closes the inner <svg>.
      "<svg><foreignObject><div></svg></div></foreignObject><style>.a{background:url(&quot;https://cdn.example/a),url(/apps/notes/z)&quot;)}</style></svg>",
      "<svg><title/><svg></title></svg><style>.a{background:url(&quot;https://cdn.example/a),url(/apps/notes/z)&quot;)}</style></svg>",
    ];
    for (const page of theirs) {
      await everySplit(page, markup, page);
      await everySplit(page, xml, page);
    }
    // With neither, and an HTML `<style>` before any `<svg>` as before.
    const own = '<style>.b::after{content:"&"}.a{background:url(/apps/notes/z)}</style><svg><style>.a{background:url(/apps/notes/z)}</style></svg>';
    await everySplit(own, markup, own.replaceAll("/apps/notes/z", `${T2}/z`));
  });

  it("reads no URL after an SVG `<style>` or `<script>` that held markup: where the browser ended it is not known", async () => {
    const T2 = `/apps/notes/~s/${T}`;
    const theirs = [
      // The `<img>` is the browser's (it leaves the <svg>), and the `</style` and the rest are in its cdn.example URL.
      '<svg><style><img src="https://cdn.example/</style y=/apps/notes/x">',
      '<svg><style><img src="https://cdn.example/</style><img src=/apps/notes/x>',
      // In a CDATA section the `</style` is the stylesheet's text.
      '<svg><style><![CDATA[.a{background:url("https://cdn.example/</style y=/apps/notes/x")}]]></style></svg><img src="/apps/notes/y">',
      '<svg><script>"<img src=\'https://cdn.example/</script y=/apps/notes/x\'>"</script></svg><img src="/apps/notes/y">',
    ];
    for (const page of theirs) {
      await everySplit(page, markup, page);
      await everySplit(page, xml, page);
    }
    // …nor a script there for RSC rows.
    const push = '<svg><style><img src="https://cdn.example/</style><script>self.__next_f.push([1,"0:[\\"/apps/notes/a.js\\"]\\n"])</script>">';
    expect(await streamed([push], "notes", T, "http://box.local", pageRewrite)).toBe(push);
    // A character reference alone, or a whole CDATA section, leaves the end tag where it is: what follows is read as before.
    const own = [
      '<svg><style>a{content:"&"}</style></svg><img src="/apps/notes/x">',
      '<svg><style><![CDATA[.a{fill:red}]]></style></svg><img src="/apps/notes/x">',
      // …and so does a `<` that starts no markup, in a script after the <svg> (which may still be open).
      '<svg></svg><script>for (let i = 0; i < 3; i++) {}</script><img src="/apps/notes/x">',
    ];
    for (const page of own) await everySplit(page, markup, page.replace('"/apps/notes/x"', `"${T2}/x"`));
    // One that may (`<n`, a tag in the <svg>) leaves the rest of the page as it came: a 401, never a leak.
    const unsure = '<svg></svg><script>for(i=0;i<n;i++){}</script><img src="/apps/notes/x">';
    await everySplit(unsure, markup, unsure);
  });

  it("tokens only the box's path when another site's URL ends right before it: url(…),url(…), a srcset's candidates, a Link's targets", async () => {
    const T2 = `/apps/notes/~s/${T}`;
    const sheet = ".a{background:url(https://cdn.example/a.png),url(/apps/notes/b.png)}.b{background:url(\"https://cdn.example/a.png\"),url(\"/apps/notes/c.png\")}";
    await everySplit(sheet, css, sheet.replace("/apps/notes/b", `${T2}/b`).replace("/apps/notes/c", `${T2}/c`));
    const page = [
      '<img srcset="https://cdn.example/a.png 1x,/apps/notes/b.png 2x">',
      '<img srcset="https://cdn.example/a.png 1x, /apps/notes/c.png 2x">',
      // One URL that holds a comma: another site's.
      '<img srcset="https://cdn.example/a.png,/apps/notes/d.png 2x">',
      '<div style="background:url(https://cdn.example/a.png),url(/apps/notes/e.png)"></div>',
      "<style>.f{background:url(https://cdn.example/a.png),url(/apps/notes/f.png)}</style>",
      // Text is not a URL, and neither is a comment.
      "<p>/apps/notes/g</p><!-- <img src=\"/apps/notes/h.png\"> -->",
    ].join("");
    const expected = page.replace(/\/apps\/notes\/(?=[bcef]\.png)/g, `${T2}/`);
    await everySplit(page, markup, expected);
    expect(rewriteAppHeader("Link", "<https://cdn.example/a.css>,</apps/notes/b.css>; rel=preload, </apps/notes/c.css>; rel=\"preload, x\"", "notes", T))
      .toBe(`<https://cdn.example/a.css>,<${T2}/b.css>; rel=preload, <${T2}/c.css>; rel="preload, x"`);
  });

  it("finds a stylesheet's url(…) however long the text before it, quote or no quote", async () => {
    const T2 = `/apps/notes/~s/${T}`;
    for (const before of [`/*${"x".repeat(3000)}*/`, ".a{b:c}".repeat(500)]) {
      const sheet = `${before}.hero{background:url(/apps/notes/bg.png)}`;
      const expected = sheet.replace("/apps/notes/", `${T2}/`);
      expect(await streamed([sheet], "notes", T, "http://box.local", css)).toBe(expected);
      for (const i of [1, 2047, 2048, 2049, sheet.length - 30, sheet.length - 1]) expect(await streamed([sheet.slice(0, i), sheet.slice(i)], "notes", T, "http://box.local", css), `@${i}`).toBe(expected);
      const page = `<style>${sheet}</style>`;
      expect(await streamed([page.slice(0, 1500), page.slice(1500)], "notes", T, "http://box.local", markup)).toBe(`<style>${expected}</style>`);
    }
  });

  it("reads an escaped CRLF in a stylesheet's string as one newline: the string goes on, and a url( in it is that site's", async () => {
    const T2 = `/apps/notes/~s/${T}`;
    const escapedCrlf = "\\\r\n";
    // One string on cdn.example: the backslash escapes the whole CRLF, the newline the browser reads.
    const theirs = `.a{background:url("https://cdn.example/a${escapedCrlf})b url(/apps/notes/x)")}`;
    await everySplit(theirs, css, theirs);
    for (const page of [`<style>${theirs}</style>`, `<div style='${theirs.slice(3, -1)}'></div>`]) await everySplit(page, markup, page);
    // Three chunks: cut before the backslash, between it and the CR, and between the CR and the LF.
    const at = theirs.indexOf(escapedCrlf);
    for (const cuts of [[at, at + 1], [at, at + 2], [at + 1, at + 2], [at - 5, at + 2], [at + 2, at + 3]]) {
      const chunks = [theirs.slice(0, cuts[0]), theirs.slice(cuts[0], cuts[1]), theirs.slice(cuts[1])];
      expect(await streamed(chunks, "notes", T, "http://box.local", css), `cuts ${cuts}`).toBe(theirs);
    }
    // Every other byte as it came, and the box's own URL after the string still tokened.
    const own = `${theirs}.b{background:url(/apps/notes/y)}`;
    await everySplit(own, css, own.replace("/apps/notes/y", `${T2}/y`));
  });

  it("resolves a `../<id>/…` that climbs out of the token from the app's root folder against the app's own base", async () => {
    const T2 = `/apps/notes/~s/${T}`;
    const atRoot = (body: ReadableStream<Uint8Array>, appId: string, token: string, origin?: string) => rewriteAppBaseStream(body, appId, token, origin, "markup", true);
    const page = '<a href="../notes/api/items">a</a><script>fetch("../notes/api/items?x=1")</script><a href="x/../notes/y">b</a><a href="../notes2/z">c</a>';
    // Not in a script's code, read back from the reference: there a quote inside another site's URL could look like its start.
    await everySplit(page, atRoot, page.replace('"../notes/api/items"', `"${T2}/api/items"`));
    const script = `<script>fetch("https://cdn.example/'../notes/api/items")</script>`;
    await everySplit(script, atRoot, script);
    // From a deeper folder it stays under the token by itself.
    await everySplit(page, markup, page);
    expect(rewriteAppHeader("Location", "../notes/login", "notes", T, "", true)).toBe(`${T2}/login`);
    expect(rewriteAppHeader("Location", "../notes/login", "notes", T)).toBe("../notes/login");
  });

  it("rewrites the RSC rows a Next.js page inlines row by row: a long string's declared length is its new one", async () => {
    const long = `${"x".repeat(1100)}<a href="/apps/notes/b">é</a>`;
    const rows = (s: string) => `1:T${Buffer.byteLength(s).toString(16)},${s}2:I["/apps/notes/_next/static/chunks/a.js"]\n`;
    const escape = (json: string) => json.replace(/[&><\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const push = (s: string) => `<script>self.__next_f.push(${escape(JSON.stringify([1, s]))})</script>`;
    // Next.js cuts the payload into pushes anywhere: here inside the long string's text.
    const payload = rows(long);
    const page = `<link rel="stylesheet" href="/apps/notes/a.css">${push(payload.slice(0, 600))}<img src="/apps/notes/c.png">${push(payload.slice(600))}`;
    const expectedRows = rows(long.replace("/apps/notes/b", `/apps/notes/~s/${T}/b`)).replace("/apps/notes/_next", `/apps/notes/~s/${T}/_next`);
    const html = (body: ReadableStream<Uint8Array>, appId: string, token: string, origin?: string) =>
      rewriteInlineFlightStream(rewriteAppBaseStream(body, appId, token, origin, "markup"), appId, token, origin);
    for (let i = 0; i <= page.length; i += 37) {
      const out = await streamed([page.slice(0, i), page.slice(i)], "notes", T, "http://box.local", html);
      const decoded = [...out.matchAll(/self\.__next_f\.push\((.*?)\)<\/script>/g)].map((m) => JSON.parse(m[1]) as [number, string]);
      expect(decoded.every(([kind]) => kind === 1), `split @${i}`).toBe(true);
      expect(decoded.map(([, s]) => s).join(""), `split @${i}`).toBe(expectedRows);
      expect(out, `split @${i}`).toContain(`<link rel="stylesheet" href="/apps/notes/~s/${T}/a.css">`);
      expect(out, `split @${i}`).toContain(`<img src="/apps/notes/~s/${T}/c.png">`);
    }
  });

  const pageRewrite = (body: ReadableStream<Uint8Array>, appId: string, token: string, origin?: string) =>
    rewriteInlineFlightStream(rewriteAppBaseStream(body, appId, token, origin, "markup"), appId, token, origin);

  it("reads an XHTML page's RSC rows as XML too: a `<title/>` before the push is closed, not raw text", async () => {
    const xhtmlRewrite = (body: ReadableStream<Uint8Array>, appId: string, token: string, origin?: string) =>
      rewriteInlineFlightStream(rewriteAppBaseStream(body, appId, token, origin, "xml"), appId, token, origin, true);
    const page = (t: string) => `<html xmlns="http://www.w3.org/1999/xhtml"><head><title/></head><body><script>self.__next_f.push([1,"0:[\\"${t}/a.js\\"]\\n"])</script></body></html>`;
    for (let i = 0; i <= page("/apps/notes").length; i++) {
      const text = page("/apps/notes");
      expect(await streamed([text.slice(0, i), text.slice(i)], "notes", T, "http://box.local", xhtmlRewrite), `split @${i}`).toBe(page(`/apps/notes/~s/${T}`));
    }
    // The same bytes as an HTML page: `<title/>` is raw text to its end tag, and the push in it no row.
    expect(await streamed([page("/apps/notes")], "notes", T, "http://box.local", pageRewrite)).toBe(page("/apps/notes"));
  });

  it("passes a push it cannot decode on as it came, and rewrites the rest of the page", async () => {
    const bad = `<script>self.__next_f.push([1,"a\\xb /apps/notes/x"])</script>`;
    const page = `<img src="/apps/notes/a.png">${bad}<img src="/apps/notes/c.png"><script>self.__next_f.push([1,"2:I[\\"/apps/notes/_next/a.js\\"]\\n"])</script>`;
    const expected = `<img src="/apps/notes/~s/${T}/a.png">${bad}<img src="/apps/notes/~s/${T}/c.png"><script>self.__next_f.push([1,"2:I[\\"/apps/notes/~s/${T}/_next/a.js\\"]\\n"])</script>`;
    for (let i = 0; i <= page.length; i++) {
      expect(await streamed([page.slice(0, i), page.slice(i)], "notes", T, "http://box.local", pageRewrite).catch(String), `split @${i}`).toBe(expected);
    }
  });

  it("takes only a push that is a <script>'s content for RSC rows: a page showing one keeps its markup in place", async () => {
    const cases = [
      // Page text that shows a push (text, which is no URL either).
      [
        `<pre>self.__next_f.push([1,"unterminated /apps/notes/x</pre><img src="/apps/notes/c.png"><script>self.__next_f.push([1,""])</script>`,
        `<pre>self.__next_f.push([1,"unterminated /apps/notes/x</pre><img src="/apps/notes/~s/${T}/c.png"><script>self.__next_f.push([1,""])</script>`,
      ],
      // A comment that shows one, string unterminated: the real push after it is still a row.
      [
        `<!--<script>self.__next_f.push([1,"--><script>self.__next_f.push([1,"0:[\\"/apps/notes/a.js\\"]\\n"])</script>`,
        `<!--<script>self.__next_f.push([1,"--><script>self.__next_f.push([1,"0:[\\"/apps/notes/~s/${T}/a.js\\"]\\n"])</script>`,
      ],
      // A string the browser's </script> ends: what follows it is markup.
      [
        `<script>self.__next_f.push([1,"a</script><img src=/apps/notes/c.png>"])</script>`,
        `<script>self.__next_f.push([1,"a</script><img src=/apps/notes/~s/${T}/c.png>"])</script>`,
      ],
    ];
    for (const [page, expected] of cases) {
      for (let i = 0; i <= page.length; i++) {
        expect(await streamed([page.slice(0, i), page.slice(i)], "notes", T, "http://box.local", pageRewrite).catch(String), `${page} @${i}`).toBe(expected);
      }
    }
    // A real push is still a row when the page's look-back window cuts it off its <script> tag.
    const escape = (json: string) => json.replace(/[&><\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const push = (s: string) => `<script>self.__next_f.push(${escape(JSON.stringify([1, `1:T${s.length.toString(16)},${s}`]))})</script>`;
    // The reference within a URL's look-back of the string's quote, past a window that starts inside the tag.
    const long = `${"x".repeat(2010)}<a href="/apps/notes/b">b</a>`;
    const page = `${"y".repeat(100)}${push(long)}`;
    const expected = `${"y".repeat(100)}${push(long.replace("/apps/notes/b", `/apps/notes/~s/${T}/b`))}`;
    for (let i = 0; i <= page.length; i += i > 2100 && i < 2250 ? 1 : 29) {
      expect(await streamed([page.slice(0, i), page.slice(i)], "notes", T, "http://box.local", pageRewrite), `long @${i}`).toBe(expected);
    }
  });

  it("passes adjacent references on as they come, holding back no more than the last one", async () => {
    const encoder = new TextEncoder();
    let push!: (s: string) => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { push = (s) => c.enqueue(encoder.encode(s)); } });
    const reader = rewriteAppBaseStream(body, "notes", T).getReader();
    const next = () => Promise.race([reader.read().then((r) => new TextDecoder().decode(r.value)), new Promise<string>((resolve) => setTimeout(() => resolve("(nothing yet)"), 500))]);
    push("/apps/notes/");
    for (let i = 0; i < 20; i++) {
      push("/apps/notes/");
      // The one before is decided (no token follows it) and goes out; only the newest waits for its next characters.
      expect(await next(), `chunk ${i}`).toBe(`/apps/notes/~s/${T}/`);
    }
    void reader.cancel();
  });

  it("keeps an RSC payload readable: a long string's declared length is its rewritten one, binary rows as they came", async () => {
    const long = `${"x".repeat(1024)}<a href="/apps/notes/b/2">é</a>`;
    const bytes = (s: string) => Buffer.byteLength(s).toString(16);
    const binary = "/apps/notes/x\n";
    const rows = [
      '0:["$","link",null,{"href":"/apps/notes/_next/a.css","precedence":"next"}]\n',
      `1:T${bytes(long)},${long}`,
      `2:o${bytes(binary)},${binary}`,
      '3:["$","img",null,{"src":"https://cdn.example/apps/notes/a.png"}]\n',
    ];
    const rewrittenLong = long.replace("/apps/notes/", `/apps/notes/~s/${T}/`);
    const expected = [
      `0:["$","link",null,{"href":"/apps/notes/~s/${T}/_next/a.css","precedence":"next"}]\n`,
      `1:T${bytes(rewrittenLong)},${rewrittenLong}`,
      rows[2],
      rows[3],
    ].join("");
    const payload = rows.join("");
    for (let i = 0; i <= payload.length; i += 7) {
      expect(await streamed([payload.slice(0, i), payload.slice(i)], "notes", T, "http://box.local", rewriteFlightStream), `split @${i}`).toBe(expected);
    }
    expect(isFlightType("text/x-component; charset=utf-8")).toBe(true);
    expect(isFlightType("text/html")).toBe(false);
  });
});
