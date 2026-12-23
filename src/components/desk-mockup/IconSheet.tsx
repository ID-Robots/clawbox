"use client";

import { DESK_APP_IDS } from "@/components/desk/app-icons";
import { DESK_GLYPH_NAMES } from "@/components/desk/glyphs";
import { deskStyleGlyph as deskGlyph, deskStyleIcon as deskAppIcon } from "@/components/desk/pack";
import type { DesktopStyleId } from "@/lib/desktop-style";
import "@/components/desk/desk.css";

const APP_SIZES = [56, 40, 24] as const;
/** `file_code` is what Files draws for `code`. */
const FILE_TYPES = ["folder", "folder_open", "folder_zip", "draft", "text_snippet", "article", "picture_as_pdf", "table_chart", "slideshow", "image", "movie", "music_note", "file_code", "data_object"];

/** Every icon of one direction at the sizes the shell uses. */
export default function IconSheet({ style }: { style: DesktopStyleId }) {
  return (
    <div className="desk-sheet" data-testid="icon-sheet">
      <h2>App icons</h2>
      <div className="desk-sheet-apps">
        {DESK_APP_IDS.map((id) => (
          <figure key={id}>
            <div>
              {APP_SIZES.map((size) => (
                <span key={size} data-desk-part="tile" className={size === 40 ? "w-10" : size === 24 ? "w-6" : undefined} style={{ width: size, height: size }}>{deskAppIcon(style, id)}</span>
              ))}
            </div>
            <figcaption>{id}</figcaption>
          </figure>
        ))}
      </div>
      <h2>File types</h2>
      <div className="desk-sheet-files">
        {FILE_TYPES.map((name) => (
          <figure key={name}>
            <span className="desk-glyph" data-glyph={name}>{deskGlyph(style, name, 36)}</span>
            <figcaption>{name}</figcaption>
          </figure>
        ))}
      </div>
      <h2>Menu, tray and window glyphs</h2>
      <div className="desk-sheet-glyphs">
        {DESK_GLYPH_NAMES.filter((name) => !FILE_TYPES.includes(name)).map((name) => (
          <figure key={name}>
            <span className="desk-glyph" data-glyph={name}>{deskGlyph(style, name, name === "code" ? 19 : 24)}</span>
            <span className="desk-glyph" data-glyph={name}>{deskGlyph(style, name, 16)}</span>
            <figcaption>{name}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}
