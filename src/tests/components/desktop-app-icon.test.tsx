import fs from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import DesktopAppIcon from "@/components/DesktopAppIcon";
import { APP_SYMBOLS } from "@/lib/desktop-app-art";
import { APP_GLYPHS, apps } from "@/lib/desktop-apps";

const draw = (id: string, shape: Parameters<typeof DesktopAppIcon>[0]["shape"] = "tile") => render(<DesktopAppIcon id={id} shape={shape} />).container;

describe("DesktopAppIcon", () => {
  it.each([...apps.map((app) => app.id), "setup"])("draws %s: a tile, and a symbol or its artwork on it", (id) => {
    const icon = draw(id);
    expect(icon.querySelector(`.app-icon[data-app="${id}"] svg`)).not.toBeNull();
    const symbol = icon.querySelector(".app-icon-symbol")!;
    const path = symbol.querySelector(":scope > path");
    if (path) expect(path.getAttribute("d")).toMatch(/^M[-\d]/);
    else expect(symbol.querySelector("image, svg svg, svg path")).not.toBeNull();
    // An icon beside its name says nothing of its own.
    expect(icon.querySelector(".app-icon")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("draws nothing for an id it does not know, an owner's app or a property of every object", () => {
    for (const id of ["installed-notes", "toString", "constructor"]) expect(draw(id).innerHTML).toBe("");
  });

  // The outlines are copies of the icon font's glyphs: a glyph changed in
  // APP_GLYPHS (the chat's step marks read it too) is redrawn here as well.
  it("draws the glyph APP_GLYPHS names", () => {
    expect(Object.fromEntries(Object.keys(APP_SYMBOLS).sort().map((id) => [id, APP_GLYPHS[id]]))).toEqual({
      clawdle: "draw_abstract", clawkeep: "shield_lock", files: "folder", "hermes-skills": "extension", "live-activity": "monitor_heart",
      "memory-shard": "diamond", screenshot: "screenshot_monitor", settings: "settings", setup: "construction", store: "storefront",
      system_update: "system_update", terminal: "terminal", vnc: "desktop_windows", web: "language",
    });
  });

  it("gives two copies of one icon gradients of their own", () => {
    const { container } = render(<><DesktopAppIcon id="files" shape="tile" /><DesktopAppIcon id="files" shape="shelf" /></>);
    const ids = [...container.querySelectorAll("defs [id]")].map((el) => el.id);
    expect(ids.length).toBeGreaterThan(6);
    expect(new Set(ids).size).toBe(ids.length);
    for (const el of container.querySelectorAll("[fill^='url('], [stroke^='url(']")) {
      const ref = /url\(#(.*)\)/.exec(el.getAttribute("fill")?.startsWith("url") ? el.getAttribute("fill")! : el.getAttribute("stroke")!)![1];
      expect(ids).toContain(ref);
    }
  });

  // public/openclaw-logo.svg floats and snaps its claws for ever: drawn as a
  // tile's picture it kept a resting desktop at 60 style recalcs a second.
  it("puts no picture on a tile that moves by itself", () => {
    for (const { id } of apps) {
      for (const image of draw(id).querySelectorAll("image")) {
        const href = image.getAttribute("href")!;
        expect(href, id).toMatch(/\.png$/);
        expect(fs.existsSync(path.join(process.cwd(), "public", href)), href).toBe(true);
      }
    }
  });

  it("is only the symbol in a menu's row", () => {
    const mark = draw("hermes", "mark");
    expect(mark.querySelectorAll("svg > path")).toHaveLength(0);
    expect(mark.querySelector("image")?.getAttribute("href")).toBe("/hermes-agent.png");
  });
});
