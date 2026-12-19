import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appStyleOf, injectAppStyle, resolveAppStyleId } from "@/lib/app-styles";

// TASK-3482: where the box puts an app style's CSS in a page the agent wrote.
describe("injectAppStyle", () => {
  const saved = process.env.CLAWBOX_ROOT;
  // The kit is read from the install; this checkout is one.
  beforeEach(() => { process.env.CLAWBOX_ROOT = process.cwd(); });
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAWBOX_ROOT;
    else process.env.CLAWBOX_ROOT = saved;
  });
  const opening = '<style data-clawbox-style="03-swiss-grid">';

  it("goes first in <head>, whatever its case", () => {
    const page = injectAppStyle("<!DOCTYPE html><HTML><HEAD lang=en><title>t</title></HEAD><body></body></HTML>", "03-swiss-grid");
    expect(page.startsWith(`<!DOCTYPE html><HTML><HEAD lang=en>\n${opening}`)).toBe(true);
  });

  it("makes a <head> in a page that has only <html>, and never goes before a doctype", () => {
    expect(injectAppStyle("<html><body>x</body></html>", "03-swiss-grid")).toMatch(/^<html>\n<head>\n<style data-clawbox-style="03-swiss-grid">[\s\S]*<\/style>\n<\/head><body>x/);
    expect(injectAppStyle("<!doctype html><p>x</p>", "03-swiss-grid").startsWith(`<!doctype html>\n${opening}`)).toBe(true);
    expect(injectAppStyle("<p>x</p>", "03-swiss-grid").startsWith(opening)).toBe(true);
  });

  it("never goes inside script or style text, an attribute or a comment that mentions <head>", () => {
    const page = injectAppStyle('<!doctype html><script>const template = "<head>";</script><h1>Notes</h1>', "03-swiss-grid");
    const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1];
    expect(script).toBe('const template = "<head>";');
    expect(() => new Function(script)).not.toThrow();
    expect(page.startsWith(`<!doctype html>\n${opening}`)).toBe(true);
    // A "<head>" after content is not the head: the page is left as it was, after the block.
    const rest = '<style>p::after{content:"<head>"}</style><xmp><head></xmp><div title="<head>">x</div>';
    expect(injectAppStyle(`<!doctype html>${rest}`, "03-swiss-grid")).toMatch(new RegExp(`^<!doctype html>\\n${opening}[\\s\\S]*?</style>\\n${rest.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
    // Comments before the real <head>, empty ones too, are passed over.
    expect(injectAppStyle("<!-- <head> --><!--><html>\n<!-- x --><head><title>t</title></head></html>", "03-swiss-grid")).toContain(`<!-- x --><head>\n${opening}`);
    // A ">" in a quoted attribute of <html> or <head> does not end the tag.
    expect(injectAppStyle(`<html data-note=">"><head data-note='>'><title>t</title></head></html>`, "03-swiss-grid").startsWith(`<html data-note=">"><head data-note='>'>\n${opening}`)).toBe(true);
    expect(injectAppStyle(`<html data-note=">"><body>x</body></html>`, "03-swiss-grid").startsWith(`<html data-note=">">\n<head>\n${opening}`)).toBe(true);
  });

  it("replaces another style's block instead of adding a second one", () => {
    const first = injectAppStyle("<html><head></head><body></body></html>", "05-nordic-calm");
    const second = injectAppStyle(first, "03-swiss-grid");
    expect(second.match(/data-clawbox-style=/g)).toHaveLength(1);
    expect(appStyleOf(second)).toBe("03-swiss-grid");
    expect(appStyleOf("<html></html>")).toBeNull();
  });

  it("takes only the real style element: one in a script, a comment, a <template> or an attribute is the app's own text", () => {
    const look = '<style data-clawbox-style="05-nordic-calm">p{color:red}</style>';
    // "</ <style …>" is a comment to HTML, and "<style" + no-break space + "data-…" one tag name.
    const app = `<script>const css = '${look}';</script><!-- ${look} --><template>${look}</template><div title='${look}'>x</div>`
      + `</ ${look}${look.replace("<style ", "<style\u00a0")}`;
    const page = `<!doctype html><html><head><title>t</title></head><body>${app}</body></html>`;
    expect(appStyleOf(page)).toBeNull();
    const styled = injectAppStyle(page, "03-swiss-grid");
    expect(styled).toContain(app);
    expect(styled.match(/data-clawbox-style=/g)).toHaveLength(7);
    expect(appStyleOf(styled)).toBe("03-swiss-grid");
    // The element itself is still known with other attributes, and the marker only as its own attribute.
    expect(appStyleOf('<style media="all" data-clawbox-style="05-nordic-calm">x</style>')).toBe("05-nordic-calm");
    expect(appStyleOf(`<style title='a data-clawbox-style="05-nordic-calm"'>x</style>`)).toBeNull();
  });

  it("knows a style by id, number, name or slug, and nothing else", () => {
    for (const given of ["18-paper-ink", "18", "Paper & Ink", "paper-ink", " PAPER-INK "]) expect(resolveAppStyleId(given), given).toBe("18-paper-ink");
    for (const given of ["3", "03"]) expect(resolveAppStyleId(given), given).toBe("03-swiss-grid");
    for (const given of ["", "21", "paper", "../03-swiss-grid"]) expect(resolveAppStyleId(given), given).toBeNull();
  });
});
