"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { DemoTheme } from "@/lib/chat-demo/protocol";
import { DEMO_SCENES, askQuery, demoScene, fitsScreen, isDemoWord, readAsk, type DemoAsk, type DemoDress, type DemoLook, type DemoProgress, type DemoScreen, type DemoWord } from "@/lib/holiday-demo/protocol";
import { mockToast } from "@/components/desk-mockup/mock-box";
import DemoDesktop from "./DemoDesktop";
import "@/components/desk-mockup/mockup.css";
import "./holiday-demo.css";

/**
 * /holiday-demo (TASK-3849): the new desktop with the new chat and its suggested
 * replies inside, as one page to try by hand. An internal page, English only.
 * On a big screen a small bar over a framed desktop; on a phone the desktop
 * itself, with the same choices behind one small button.
 */

const LOOKS: [DemoLook, string][] = [["current", "Current"], ["keycap", "A Keycap"], ["cutout", "B Cutout"], ["drafting", "C Drafting"]];
const THEMES: [DemoTheme, string][] = [["dark", "Dark"], ["light", "Light"]];
const SCREENS: [DemoScreen, string][] = [["desktop", "Desktop"], ["phone", "Phone"]];
const SCRIPTED = "Demo: invented data, scripted answers.";

function Choice<T extends string>({ label, options, value, onPick }: { label: string; options: [T, string][]; value: T; onPick: (id: T) => void }) {
  return (
    <div role="group" aria-label={label} className="desk-studio-group">
      {options.map(([id, name]) => <button key={id} type="button" aria-pressed={id === value} onClick={() => onPick(id)} data-testid={`demo-${id}`}>{name}</button>)}
    </div>
  );
}

function SceneList({ current, onPick, screen }: { current: string | null; onPick: (id: string | null) => void; /** Only what this screen can show. */ screen?: DemoScreen }) {
  return (
    <div className="hd-scenes">
      {DEMO_SCENES.map(({ group, scenes }) => (
        <section key={group}>
          <h2>{group}</h2>
          <ul>
            {scenes.filter((scene) => !screen || fitsScreen(scene, screen)).map((scene) => (
              <li key={scene.id}>
                <button type="button" aria-current={scene.id === current || undefined} title={scene.note} onClick={() => onPick(scene.id)} data-testid={`scene-${scene.id}`}>
                  {scene.title}
                  {!screen && !fitsScreen(scene, "desktop") && <small>Phone</small>}
                  {!screen && !fitsScreen(scene, "phone") && <small>Desktop</small>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** What plays, in words; and the two ways on from it. */
function NowPlaying({ ask, progress, onPick }: { ask: DemoAsk; progress: DemoProgress | null; onPick: (id: string | null) => void }) {
  const scene = demoScene(ask.scene);
  if (!scene) return null;
  const done = progress?.state === "done";
  return (
    <div className="hd-now" role="status">
      <span><strong>{scene.title}</strong> {scene.note} <em>{done ? "Done, the chat is yours: type anything." : progress ? `Step ${Math.min(progress.at + 1, progress.total)} of ${progress.total}: ${progress.label}.` : "Starting."}</em></span>
      <button type="button" onClick={() => onPick(scene.id)} data-testid="demo-again">Again</button>
      <button type="button" onClick={() => onPick(null)} data-testid="demo-free">Free chat</button>
    </div>
  );
}

const never = () => () => undefined;
const isPhone = () => window.innerWidth < 768 || (window.matchMedia("(pointer: coarse)").matches && Math.min(window.innerWidth, window.innerHeight) < 500);
let kind: "phone" | "big" | null = null;

export default function HolidayDemo() {
  // Decided once: a phone that is turned stays what it was.
  const where = useSyncExternalStore(never, () => (kind ??= isPhone() ? "phone" : "big"), () => null);
  if (!where) return null;
  return where === "phone" ? <OnPhone /> : <OnDesk />;
}

const askedFor = () => readAsk(new URLSearchParams(window.location.search));
/** The address keeps the choices, so a reload and a link show the same thing. */
const keep = (ask: DemoAsk) => window.history.replaceState(window.history.state, "", `?${askQuery(ask)}`);
const again = (ask: DemoAsk, scene: string | null): DemoAsk => ({ ...ask, scene, run: String(Number(ask.run) + 1) });

function OnDesk() {
  const [ask, setAsk] = useState(askedFor);
  const [screen, setScreen] = useState<DemoScreen>(() => { const scene = demoScene(ask.scene); return scene && !fitsScreen(scene, "desktop") ? "phone" : "desktop"; });
  const [progress, setProgress] = useState<DemoProgress | null>(null);
  const [menu, setMenu] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const { look, theme, scene, run } = ask;

  // A new scene is a new box, so it is a new frame. Every other choice is told
  // to the desktop that is already up: its windows and its chat stay.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const src = useMemo(() => `/holiday-demo/desktop?${askQuery({ look, theme, scene, run })}`, [scene, run]);
  const dressFrame = useCallback((dress: DemoDress) => frame.current?.contentWindow?.postMessage({ holiday: "dress", dress } satisfies DemoWord, window.location.origin), []);
  const change = (more: Partial<DemoDress>) => { const next = { ...ask, ...more }; setAsk(next); keep(next); dressFrame({ look: next.look, theme: next.theme }); };
  const pick = (id: string | null) => {
    const next = again(ask, id);
    const wanted = demoScene(id);
    if (wanted && !fitsScreen(wanted, screen)) setScreen(screen === "phone" ? "desktop" : "phone");
    setMenu(false); setProgress(null); setAsk(next); keep(next);
  };

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow || !isDemoWord(event.data)) return;
      const word = event.data;
      if (word.holiday === "progress" && word.run === run) setProgress(word.progress);
      if (word.holiday === "theme") setAsk((was) => { const next = { ...was, theme: word.theme }; keep(next); dressFrame({ look: next.look, theme: next.theme }); return next; });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [run, dressFrame]);

  // The menu closes on Escape, on a press beside it, and when the desktop is pressed.
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(false); };
    const onPress = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setMenu(false); };
    const onBlur = () => setMenu(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPress);
    window.addEventListener("blur", onBlur);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("pointerdown", onPress); window.removeEventListener("blur", onBlur); };
  }, [menu]);

  return (
    <div className="desk-studio hd" data-theme={theme}>
      <header>
        <Choice label="Style" options={LOOKS} value={look} onPick={(id) => change({ look: id })} />
        <Choice label="Theme" options={THEMES} value={theme} onPick={(id) => change({ theme: id })} />
        <Choice label="Screen" options={SCREENS} value={screen} onPick={setScreen} />
        <div className="hd-menu" ref={box}>
          <div className="desk-studio-group"><button type="button" aria-expanded={menu} aria-pressed={menu} onClick={() => setMenu(!menu)} data-testid="demo-scenes">Chat scenes</button></div>
          {menu && <div className="hd-panel"><SceneList current={scene} onPick={pick} /></div>}
        </div>
        <p>{look === "current" && theme === "light" ? "Today's desktop has no light version: only the chat changes. " : ""}{SCRIPTED}</p>
        <NowPlaying ask={ask} progress={progress} onPick={pick} />
      </header>
      <main data-screen={screen}>
        <iframe key={src} ref={frame} src={src} title="ClawBox desktop, demo" allow="autoplay; clipboard-write" data-testid="demo-frame" onLoad={() => dressFrame({ look, theme })} />
      </main>
    </div>
  );
}

function OnPhone() {
  const [ask, setAsk] = useState(askedFor);
  const [progress, setProgress] = useState<DemoProgress | null>(null);
  const [menu, setMenu] = useState(false);
  const { look, theme, scene } = ask;
  const change = useCallback((more: Partial<DemoDress>) => setAsk((was) => { const next = { ...was, ...more }; keep(next); return next; }), []);
  // The phone has no bar to say it on, so the desktop says it once, as it comes up.
  const up = progress?.state === "done" && !scene;
  useEffect(() => { if (!up) return; const say = setTimeout(() => mockToast(SCRIPTED), 1200); return () => clearTimeout(say); }, [up]);
  const pick = (id: string | null) => window.location.replace(`/holiday-demo?${askQuery(again(ask, id))}`);
  return (
    <>
      <DemoDesktop ask={ask} dress={ask} onProgress={setProgress} onTheme={useCallback((next) => change({ theme: next }), [change])} />
      <button type="button" className="hd-tab" onClick={() => setMenu(true)} aria-label="Demo menu" data-testid="demo-menu">Demo</button>
      {menu && (
        <div className="hd-sheet" role="dialog" aria-label="Demo menu">
          <div className="hd-sheet-head"><p>{SCRIPTED}</p><button type="button" onClick={() => setMenu(false)} data-testid="demo-menu-close">Close</button></div>
          <Choice label="Style" options={LOOKS} value={look} onPick={(id) => change({ look: id })} />
          <Choice label="Theme" options={THEMES} value={theme} onPick={(id) => change({ theme: id })} />
          <NowPlaying ask={ask} progress={progress} onPick={pick} />
          <SceneList current={scene} onPick={pick} screen="phone" />
        </div>
      )}
    </>
  );
}
