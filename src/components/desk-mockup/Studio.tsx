"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { DesktopStyleId, DesktopStyleTheme } from "@/lib/desktop-style";
import IconSheet from "./IconSheet";
import { SCENARIOS, type Scenario } from "./mock-box";
import "./mockup.css";

const LOOKS: ReadonlyArray<{ id: DesktopStyleId | "current"; label: string }> = [
  { id: "current", label: "Current" }, { id: "keycap", label: "A  Keycap" }, { id: "cutout", label: "B  Cutout" }, { id: "drafting", label: "C  Drafting" },
];
const SCENE_LABEL: Record<Scenario, string> = { calm: "Calm", busy: "Busy", attention: "Needs attention" };

function Choice<T extends string>({ label, options, value, onPick, disabled }: { label: string; options: ReadonlyArray<{ id: T; label: string }>; value: T; onPick: (id: T) => void; disabled?: boolean }) {
  return (
    <div role="group" aria-label={label} className="desk-studio-group">
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={o.id === value} disabled={disabled} onClick={() => onPick(o.id)} data-testid={`studio-${o.id}`}>{o.label}</button>
      ))}
    </div>
  );
}

/** The bar over the mockup: which direction, light or dark, which screen, what is going on. */
export default function Studio() {
  const [look, setLook] = useState<DesktopStyleId | "current">("keycap");
  const [theme, setTheme] = useState<DesktopStyleTheme>("dark");
  const [screen, setScreen] = useState<"desktop" | "phone">("desktop");
  const [scenario, setScenario] = useState<Scenario>("calm");
  const [ground, setGround] = useState<"picture" | "plain">("picture");
  const [sound, setSound] = useState(false);
  const [sheet, setSheet] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);

  const style = look === "current" ? "" : `${look}-${theme}`;
  const plain = ground === "plain" && look !== "current";
  // The frame is loaded once per scenario; every other choice is told to the
  // desktop that is already up, so its open windows and menus stay.
  const [src, setSrc] = useState("/desktop-mockups/shell?style=keycap-dark&scenario=calm");
  const load = (next: Scenario) => {
    setScenario(next);
    setSrc(`/desktop-mockups/shell?style=${style}&scenario=${next}&ground=${plain ? "plain" : "picture"}&sound=${sound ? 1 : 0}`);
  };
  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ desktopMockup: { style, plain, sound } }, location.origin);
  }, [style, plain, sound]);

  const toggles: ReactNode = (
    <div className="desk-studio-group">
      <button type="button" aria-pressed={sound} onClick={() => setSound((on) => !on)} disabled={look === "current"} data-testid="studio-sound">Sound</button>
      <button type="button" aria-pressed={sheet} onClick={() => setSheet((on) => !on)} disabled={look === "current"} data-testid="studio-sheet">All icons</button>
    </div>
  );

  return (
    <div className="desk-studio">
      <header>
        <Choice label="Direction" options={LOOKS} value={look} onPick={(id) => { setLook(id); if (id === "current") setSheet(false); }} />
        <Choice label="Theme" options={[{ id: "dark", label: "Dark" }, { id: "light", label: "Light" }]} value={theme} onPick={setTheme} disabled={look === "current"} />
        <Choice label="Screen" options={[{ id: "desktop", label: "Desktop" }, { id: "phone", label: "Phone" }]} value={screen} onPick={setScreen} />
        <Choice label="Situation" options={SCENARIOS.map((id) => ({ id, label: SCENE_LABEL[id] }))} value={scenario} onPick={load} />
        <Choice label="Background" options={[{ id: "picture", label: "Wallpaper" }, { id: "plain", label: "Plain" }]} value={ground} onPick={setGround} disabled={look === "current"} />
        {toggles}
      </header>
      <main data-screen={screen}>
        <iframe ref={frame} src={src} title="ClawBox desktop mockup" data-testid="mockup-frame" onLoad={() => frame.current?.contentWindow?.postMessage({ desktopMockup: { style, plain, sound } }, location.origin)} />
        {sheet && look !== "current" && (
          <div className="desk-sheet-scroll" ref={(el) => { if (el) { const root = document.documentElement; root.dataset.desk = look; root.dataset.deskTheme = theme; } }}>
            <IconSheet style={look} />
          </div>
        )}
      </main>
    </div>
  );
}
