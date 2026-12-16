/**
 * @vitest-environment node
 *
 * TASK-3124, the pure half of the frame-capture bridge: which frame pages the
 * box may be asked to draw (the fallback route's whole path check), the PNG
 * header read before anything is decoded, and where the guest goes in a page —
 * whole or streamed.
 */
import { describe, expect, it } from "vitest";
import { desktopFramePath, pngSize } from "@/lib/screenshot/frame-capture";
import { FRAME_CAPTURE_GUEST_SNIPPET, frameCaptureGuestTransform, injectFrameCaptureGuest } from "@/lib/screenshot/frame-capture-guest";

const ORIGIN = "http://box.local";
const G = FRAME_CAPTURE_GUEST_SNIPPET;

describe("desktopFramePath — only a page the desktop itself frames", () => {
  it("accepts the four frame pages, as path and query", () => {
    expect(desktopFramePath("/apps/dashboard/", ORIGIN)).toBe("/apps/dashboard/");
    expect(desktopFramePath("http://box.local/apps/dashboard/stats?range=7d#top", ORIGIN)).toBe("/apps/dashboard/stats?range=7d");
    expect(desktopFramePath("/apps/dashboard", ORIGIN)).toBe("/apps/dashboard");
    expect(desktopFramePath("/app/todo-list", ORIGIN)).toBe("/app/todo-list");
    expect(desktopFramePath("/setup-api/webapps?app=todo-list", ORIGIN)).toBe("/setup-api/webapps?app=todo-list");
    expect(desktopFramePath("/setup-api/webapps?app=todo-list&file=page.html", ORIGIN)).toBe("/setup-api/webapps?app=todo-list&file=page.html");
    expect(desktopFramePath("/setup-api/files/Documents/report%20q3.pdf", ORIGIN)).toBe("/setup-api/files/Documents/report%20q3.pdf");
    // The box's own loopback origin, written with its default port.
    expect(desktopFramePath("/apps/dashboard/", "http://127.0.0.1:80")).toBe("/apps/dashboard/");
    expect(desktopFramePath("http://127.0.0.1/login", "http://127.0.0.1:80")).toBeNull();
  });

  it("refuses another origin, credentials in the URL and every other path", () => {
    for (const src of [
      "http://evil.example/apps/x/",
      "//evil.example/apps/x/",
      "/\\evil.example/apps/x/",
      "http://box.local:8080/apps/x/",
      "https://box.local/apps/x/",
      "http://user:pw@box.local/apps/x/",
      "/setup-api/kv",
      "/setup-api/preferences?all=1",
      "/",
      "/login",
      "/app/x/extra",
      "/apps/",
      "/apps/bad id/",
      "/setup-api/webapps",
      "/setup-api/webapps?app=../x",
      "/setup-api/files",
      "/setup-api/files/",
      "/setup-api/files?dir=/",
      "/setup-api/files/Documents?zip=ticket",
      // A file opened top-level would be a page on the box's own origin: the PDF viewer's PDF only.
      "/setup-api/files/Documents/page.html",
      "/setup-api/files/Documents/drawing.svg",
      "/setup-api/files/Documents/notes.txt",
      "/setup-api/files/a.pdf/../page.html",
      "javascript:alert(1)",
      "data:text/html,<p>",
      "",
    ]) {
      expect(desktopFramePath(src, ORIGIN), src).toBeNull();
    }
  });

  it("resolves dot segments and their encodings BEFORE the shape is checked", () => {
    expect(desktopFramePath("/apps/x/../../setup-api/kv", ORIGIN)).toBeNull();
    expect(desktopFramePath("/apps/x/%2e%2e/%2e%2e/setup-api/kv", ORIGIN)).toBeNull();
    expect(desktopFramePath("/apps/x/..\\..\\setup-api\\kv", ORIGIN)).toBeNull();
    expect(desktopFramePath("/setup-api/files/../kv", ORIGIN)).toBeNull();
    expect(desktopFramePath("/apps/x/a/../b", ORIGIN)).toBe("/apps/x/b");
  });
});

describe("pngSize — read off the header, nothing decoded", () => {
  const header = (w: number, h: number) => {
    const b = new Uint8Array(24);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(b.buffer).setUint32(16, w);
    new DataView(b.buffer).setUint32(20, h);
    return b;
  };
  it("answers a PNG's size and nothing else's", () => {
    expect(pngSize(header(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(pngSize(header(50_000, 50_000))).toEqual({ width: 50_000, height: 50_000 });
    expect(pngSize(header(1, 1).subarray(0, 20))).toBeNull();
    const jpeg = header(1, 1);
    jpeg[0] = 0xff;
    expect(pngSize(jpeg)).toBeNull();
    const noIhdr = header(1, 1);
    noIhdr[12] = 0x41;
    expect(pngSize(noIhdr)).toBeNull();
  });
});

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (s: string) => new TextEncoder().encode(s);

describe("injectFrameCaptureGuest — first in the page, before anything of the app's", () => {
  it("goes after <head>, else <html>, else the doctype, else at the start", () => {
    expect(text(injectFrameCaptureGuest(bytes('<!doctype html><html lang="en"><head class="h"><script>app()</script>')))).toBe(
      `<!doctype html><html lang="en"><head class="h">${G}<script>app()</script>`,
    );
    expect(text(injectFrameCaptureGuest(bytes("<!DOCTYPE html><HTML><BODY>x")))).toBe(`<!DOCTYPE html><HTML>${G}<BODY>x`);
    expect(text(injectFrameCaptureGuest(bytes("<!doctype html><p>x")))).toBe(`<!doctype html>${G}<p>x`);
    expect(text(injectFrameCaptureGuest(bytes("<p>x</p>")))).toBe(`${G}<p>x</p>`);
    // <header> is not <head>.
    expect(text(injectFrameCaptureGuest(bytes("<html><body><header>h</header>")))).toBe(`<html>${G}<body><header>h</header>`);
    // A comment may come before the doctype — ended by `--!>` too, as the parser ends it — and the guest still goes after it.
    expect(text(injectFrameCaptureGuest(bytes("<!-- banner --!><!doctype html><p>x")))).toBe(`<!-- banner --!><!doctype html>${G}<p>x`);
    expect(text(injectFrameCaptureGuest(bytes("<!--><!-- a --><!doctype html><p>x")))).toBe(`<!--><!-- a --><!doctype html>${G}<p>x`);
    // A doctype after a tag sets nothing.
    expect(text(injectFrameCaptureGuest(bytes("<p>x<!doctype html>")))).toBe(`${G}<p>x<!doctype html>`);
  });

  it("never pushes a leading <meta charset> out of the browser's 1 KiB prescan", async () => {
    const page = '<!doctype html><html><head>\n  <meta charset="utf-8"><title>Caf\u00e9</title></head><body>x</body></html>';
    const expected = page.replace('<meta charset="utf-8">', `<meta charset="utf-8">${G}`);
    expect(text(injectFrameCaptureGuest(bytes(page)))).toBe(expected);
    expect((await streamed([page.slice(0, 30), page.slice(30)])).out).toBe(expected);
    const httpEquiv = '<html><head><meta http-equiv="Content-Type" content="text/html; charset=windows-1251"><title>t</title>';
    expect(text(injectFrameCaptureGuest(bytes(httpEquiv)))).toBe(httpEquiv.replace("windows-1251\">", `windows-1251">${G}`));
    // Past the prescan window a meta tag decides nothing: the guest goes after <head>.
    const late = `<html><head><title>${"x".repeat(1100)}</title><meta charset="utf-8">`;
    expect(text(injectFrameCaptureGuest(bytes(late)))).toBe(late.replace("<head>", `<head>${G}`));
  });

  it("goes only between real tags: never into a script's text, a comment or an attribute value", async () => {
    const inScript = `<head><script>const tpl = '<meta charset="utf-8">';window.ready=true;</script><body>`;
    expect(text(injectFrameCaptureGuest(bytes(inScript)))).toBe(inScript.replace("<head>", `<head>${G}`));
    expect((await streamed([inScript.slice(0, 20), inScript.slice(20)])).out).toBe(inScript.replace("<head>", `<head>${G}`));
    // No <head> at all: a charset or <head> in script text still decides nothing.
    const noHead = `<!doctype html><html><script>var a = "<head>", b = '<meta charset=x>';</script><p>x`;
    expect(text(injectFrameCaptureGuest(bytes(noHead)))).toBe(noHead.replace("<html>", `<html>${G}`));
    const comment = "<!doctype html><!-- <head> --><html><head><title>t</title>";
    expect(text(injectFrameCaptureGuest(bytes(comment)))).toBe(comment.replace("<html><head>", `<html><head>${G}`));
    const attribute = `<html data-x="<head>" data-y='<meta charset="x">'><head><title>a > b</title>`;
    expect(text(injectFrameCaptureGuest(bytes(attribute)))).toBe(attribute.replace("'><head>", `'><head>${G}`));
    const style = "<html><style>/* <head> */</style><HEAD><title>t</title>";
    expect(text(injectFrameCaptureGuest(bytes(style)))).toBe(style.replace("<HEAD>", `<HEAD>${G}`));
    // A real charset after such a script still comes before the guest.
    const realAfter = `<head><script>"<meta charset=x>"</script><meta charset="utf-8"><title>t</title>`;
    expect(text(injectFrameCaptureGuest(bytes(realAfter)))).toBe(realAfter.replace('"utf-8">', `"utf-8">${G}`));
    // A comment the parser ends at `--!>`: what follows it is read, so the guest stays after the doctype, after <head>.
    const bang = "<!-- banner --!><!doctype html><html><head><title>x</title></head><body>x";
    expect(text(injectFrameCaptureGuest(bytes(bang)))).toBe(bang.replace("<head>", `<head>${G}`));
    expect((await streamed([bang.slice(0, 10), bang.slice(10)])).out).toBe(bang.replace("<head>", `<head>${G}`));
  });

  it("is one script that removes itself and carries nothing but ASCII", () => {
    expect(G.startsWith("<script>")).toBe(true);
    expect(G.endsWith("</script>")).toBe(true);
    expect(G.slice(8, -9)).not.toContain("</script");
    expect(G).toContain("removeChild(me)");
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(G)).toBe(true);
    expect(() => new Function(G.slice(8, -9))).not.toThrow();
  });
});

async function streamed(chunks: string[], delay = false): Promise<{ out: string; firstAt: number }> {
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(bytes(chunk));
        if (delay) await new Promise((r) => setTimeout(r, 5));
      }
      controller.close();
    },
  });
  const reader = source.pipeThrough(frameCaptureGuestTransform()).getReader();
  let out = "";
  let reads = 0;
  let firstAt = -1;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (firstAt < 0) firstAt = reads;
    reads++;
    out += text(value);
  }
  return { out, firstAt };
}

describe("frameCaptureGuestTransform — the same, for a page that streams", () => {
  it("holds bytes only until <head> is whole, then lets everything through as it comes", async () => {
    const { out } = await streamed(["<!doctype html><html><he", "ad><title>t</ti", "tle></head>", "<body>shell", " and more</body>"], true);
    expect(out).toBe(`<!doctype html><html><head>${G}<title>t</title></head><body>shell and more</body>`);
  });

  it("stops looking once <body> shows, and at the end of a page with neither", async () => {
    expect((await streamed(["<html>", "<body>x", "y</body>"])).out).toBe(`<html>${G}<body>xy</body>`);
    expect((await streamed(["<p>a", "b</p>"])).out).toBe(`${G}<p>ab</p>`);
    expect((await streamed([])).out).toBe("");
  });

  it("takes no <body> in a script's text for the page's — a <meta charset> in a later chunk still comes before the guest", async () => {
    const page = `<!doctype html><html><head><script>var tpl = "<body>";</script><meta charset="windows-1251"><title>t</title></head><body>x</body>`;
    const split = page.indexOf("<meta");
    const { out } = await streamed([page.slice(0, split), page.slice(split)], true);
    expect(out).toBe(page.replace('"windows-1251">', `"windows-1251">${G}`));
  });

  it("finds <head> in a page sent one byte at a time", async () => {
    const page = `<!doctype html><html><!-- ${"c".repeat(3000)} --><head><title>t</title></head><body>b</body></html>`;
    const { out } = await streamed(page.split(""));
    expect(out).toBe(page.replace("<head>", `<head>${G}`));
  });

  it("stops looking after 64 KiB", async () => {
    const big = "x".repeat(70 * 1024);
    const { out } = await streamed([big, "<head>late"]);
    expect(out).toBe(`${G}${big}<head>late`);
  });
});
