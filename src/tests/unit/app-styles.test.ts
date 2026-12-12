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

  it("replaces another style's block instead of adding a second one", () => {
    const first = injectAppStyle("<html><head></head><body></body></html>", "05-nordic-calm");
    const second = injectAppStyle(first, "03-swiss-grid");
    expect(second.match(/data-clawbox-style=/g)).toHaveLength(1);
    expect(appStyleOf(second)).toBe("03-swiss-grid");
    expect(appStyleOf("<html></html>")).toBeNull();
  });

  it("knows a style by id, number, name or slug, and nothing else", () => {
    for (const given of ["18-paper-ink", "18", "Paper & Ink", "paper-ink", " PAPER-INK "]) expect(resolveAppStyleId(given), given).toBe("18-paper-ink");
    for (const given of ["", "21", "paper", "../03-swiss-grid"]) expect(resolveAppStyleId(given), given).toBeNull();
  });
});
