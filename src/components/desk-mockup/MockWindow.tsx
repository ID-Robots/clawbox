"use client";

import type { ReactNode } from "react";
import DeskGlyph from "@/components/DeskGlyph";
import { useDesktopStylePack } from "@/lib/desktop-style";
import { APP_GLYPHS } from "@/lib/desktop-apps";

/**
 * What a window holds in the mockup in place of the app: sample rows, so a
 * window has something in it to move, cover and focus without asking for the
 * owner's data. Files and Terminal are the real apps on sample data.
 */
const ROWS: Readonly<Record<string, ReadonlyArray<readonly [glyph: string, label: string, value: string]>>> = {
  settings: [["public", "Network", "Connected"], ["visibility", "Appearance", "Lobster Orbital"], ["notifications", "Notices", "On"], ["lock", "Security", "Password set"], ["system_update", "Updates", "Up to date"]],
  clawkeep: [["shield", "Last backup", "6 hours ago"], ["schedule", "Schedule", "Every day, 03:00"], ["folder", "Folders", "4"], ["lock", "Encryption", "On"]],
  store: [["storefront", "Plant Watch", "Installed"], ["storefront", "Pantry List", "Installed"], ["storefront", "Tide Table", "Get"], ["storefront", "Bread Timer", "Get"]],
  coding: [["task_alt", "plant-watch", "Finished"], ["progress_activity", "tide-table", "Running"], ["schedule", "bread-timer", "Waiting"]],
  "live-activity": [["smart_toy", "Coding run", "4 min"], ["shield", "Backup", "1 min"], ["download", "Voice model", "42 %"]],
  vault: [["password", "Garden forum", "Saved"], ["password", "Library", "Saved"], ["password", "Weather station", "Saved"]],
  system_update: [["check", "ClawBox", "4.5.1"], ["schedule", "Last checked", "Today"], ["download", "Next", "None"]],
};
const PLAIN: ReadonlyArray<readonly [string, string, string]> = [["description", "First sample row", "Ready"], ["description", "Second sample row", "Ready"], ["description", "Third sample row", "Ready"]];

const REAL = new Set(["files", "terminal"]);

function MockWindow({ app }: { app: { id: string; name: string } }) {
  const pack = useDesktopStylePack();
  const glyph = Object.prototype.hasOwnProperty.call(APP_GLYPHS, app.id) ? APP_GLYPHS[app.id] : "extension";
  return (
    <div className="desk-mock-window" data-testid="desk-mock-window">
      <div className="desk-mock-head">
        <span className="desk-mock-mark" data-desk-part={pack?.appIcon(app.id) ? "tile" : undefined}>
          {pack?.appIcon(app.id) ?? <span className="material-symbols-rounded" style={{ fontSize: 26 }}>{glyph}</span>}
        </span>
        <p>Sample content. The app itself is not part of this mockup.</p>
      </div>
      <ul>
        {(ROWS[app.id] ?? PLAIN).map(([icon, label, value]) => (
          <li key={label}>
            <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 20 }}>{icon}</span></DeskGlyph>
            <span>{label}</span>
            <span>{value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function mockWindowFor(app: { id: string; type: string; name: string }): ReactNode | null {
  return REAL.has(app.type) ? null : <MockWindow app={app} />;
}
