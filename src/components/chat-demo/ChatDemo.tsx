"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isDemoMessage, readDemoView, type DemoCommand, type DemoView } from "@/lib/chat-demo/protocol";
import { ALL_SCENES, SCENES, sceneById, sceneFits } from "@/lib/chat-demo/scenes";
import "./chat-demo.css";

/**
 * The review console for the chat (docs/design/chat.md): a list of every event,
 * and the real chat in a frame playing it. An internal page, English only, and
 * off in a production build unless the server's environment asks for it.
 */

const SPEEDS = [0.5, 1, 2, 4];
/** How long a finished scene stays before "play everything" goes on, at speed 1. */
const LINGER_MS = 1600;

interface Progress { at: number; total: number; label: string; state: "playing" | "paused" | "done"; }
const START: Progress = { at: 0, total: 1, label: "", state: "playing" };

function Choice<T extends string>({ label, value, options, off, onChange }: { label: string; value: T; options: [T, string][]; off?: (id: T) => boolean; onChange: (value: T) => void }) {
  return (
    <div className="demo-choice" role="group" aria-label={label}>
      {options.map(([id, name]) => (
        <button key={id} type="button" aria-pressed={id === value} disabled={off?.(id)} title={off?.(id) ? "This event does not exist here" : undefined} onClick={() => onChange(id)}>{name}</button>
      ))}
    </div>
  );
}

export default function ChatDemo() {
  const [view, setView] = useState<DemoView>(() => ({ harness: "openclaw", theme: "dark", surface: "popup", locale: "en" }));
  const [sceneId, setSceneId] = useState(ALL_SCENES[0].id);
  const [run, setRun] = useState(1);
  const [speed, setSpeed] = useState(1);
  const [paused, setPaused] = useState(false);
  const [everything, setEverything] = useState(false);
  const [progress, setProgress] = useState<Progress>(START);
  const [host, setHost] = useState("");
  const [narrow, setNarrow] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const list = useRef<HTMLElement>(null);
  const scene = sceneById(sceneId);

  // A scene that exists on one harness, or on the popup only, moves the view there.
  const open = useCallback((id: string, wanted: DemoView, from: "list" | "everything" = "list") => {
    const next = sceneById(id);
    const surface = next.surfaces && !next.surfaces.includes(wanted.surface) ? next.surfaces[0] : wanted.surface;
    setView({ ...wanted, harness: next.harness ?? wanted.harness, surface });
    setSceneId(next.id);
    setRun((n) => n + 1);
    setProgress(START);
    setHost("");
    setPaused(false);
    if (from === "list") setEverything(false);
    // The whole view, so a shared or reloaded link shows what the reviewer saw.
    window.history.replaceState(null, "", `?${new URLSearchParams({ scene: next.id, harness: next.harness ?? wanted.harness, theme: wanted.theme, surface, locale: wanted.locale })}`);
  }, []);

  // The address names the scene, so a finding can be linked.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const named = params.get("scene");
    const start = setTimeout(() => {
      if (named) open(named, readDemoView(params));
    }, 0);
    return () => clearTimeout(start);
  }, [open]);

  const send = useCallback((command: DemoCommand) => frame.current?.contentWindow?.postMessage(command, window.location.origin), []);
  const everythingFrom = useCallback((index: number) => { setEverything(true); open(ALL_SCENES[index].id, view, "everything"); }, [open, view]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow || !isDemoMessage(event.data)) return;
      if (event.data.demo === "host") setHost(event.data.text);
      // Pressed while the scene was still loading, when nothing listened yet.
      if (event.data.demo === "ready" && event.data.run === String(run)) {
        send({ demo: "command", do: "speed", speed });
        if (paused) send({ demo: "command", do: "pause" });
      }
      if (event.data.demo === "report" && event.data.run === String(run)) setProgress(event.data);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [run, paused, speed, send]);

  useEffect(() => {
    if (!everything || paused || progress.state !== "done") return;
    const next = ALL_SCENES.findIndex((s) => s.id === sceneId) + 1;
    const go = setTimeout(() => { if (next < ALL_SCENES.length) open(ALL_SCENES[next].id, view, "everything"); else setEverything(false); }, LINGER_MS / speed);
    return () => clearTimeout(go);
  }, [everything, paused, progress.state, sceneId, speed, open, view]);

  useEffect(() => { list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" }); }, [sceneId]);

  const src = useMemo(() => {
    const params = new URLSearchParams({ scene: sceneId, harness: view.harness, theme: view.theme, surface: view.surface, locale: view.locale, run: String(run), speed: String(speed) });
    return `/chat-demo/stage?${params.toString()}`;
    // The speed is sent to a running scene; only a new one reads it from here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneId, view, run]);

  const change = (more: Partial<DemoView>) => open(sceneId, { ...view, ...more });
  const done = progress.state === "done";
  const index = ALL_SCENES.findIndex((s) => s.id === sceneId);
  return (
    <main className="demo" data-theme={view.theme}>
      <nav className="demo-list" ref={list} aria-label="Scenes" data-open={narrow || undefined}>
        <header>
          <h1>Chat events</h1>
          <p>{ALL_SCENES.length} scenes. Scripted and invented. Nothing leaves this page, except Play on a video card: that opens YouTube&apos;s player.</p>
          <button type="button" className="demo-primary" onClick={() => { setNarrow(false); if (everything) setEverything(false); else everythingFrom(0); }}>
            {everything ? `Playing ${index + 1} of ${ALL_SCENES.length}. Stop after this one` : "Play everything"}
          </button>
        </header>
        {SCENES.map(({ group, scenes }) => (
          <section key={group}>
            <h2>{group}</h2>
            <ul>
              {scenes.map((s) => (
                <li key={s.id}>
                  <button type="button" aria-current={s.id === sceneId || undefined} onClick={() => { setNarrow(false); open(s.id, view); }}>
                    <span>{s.title}</span>
                    {s.harness && <small>{s.harness === "hermes" ? "Hermes" : "OpenClaw"}</small>}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </nav>
      <div className="demo-main">
        <div className="demo-bar">
          <button type="button" className="demo-list-toggle" aria-expanded={narrow} onClick={() => setNarrow((on) => !on)}>Scenes</button>
          <Choice label="Assistant" value={view.harness} options={[["openclaw", "OpenClaw"], ["hermes", "Hermes"]]} off={(id) => !!scene.harness && scene.harness !== id} onChange={(harness) => change({ harness })} />
          <Choice label="Where" value={view.surface} options={[["popup", "Popup"], ["page", "Full page"], ["phone", "Phone"]]} off={(id) => !!scene.surfaces && !scene.surfaces.includes(id)} onChange={(surface) => change({ surface })} />
          <Choice label="Appearance" value={view.theme} options={[["dark", "Dark"], ["light", "Light"]]} onChange={(theme) => change({ theme })} />
          <label className="demo-locale">Language
            <select value={scene.locale ?? view.locale} disabled={!!scene.locale} title={scene.locale ? "This scene is in one language" : undefined} onChange={(e) => change({ locale: e.target.value })}>
              {["en", "bg", "de", "es", "fr", "it", "ja", "nl", "sv", "zh"].map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </label>
        </div>
        <div className="demo-frame" data-surface={view.surface}>
          {sceneFits(scene, view)
            ? <iframe key={src} ref={frame} src={src} title="The chat" allow="autoplay; clipboard-write" />
            : <p>{scene.title} is not on this surface.</p>}
        </div>
        <footer className="demo-foot">
          <div className="demo-controls">
            <button type="button" className="demo-primary" disabled={done} onClick={() => { send({ demo: "command", do: paused ? "play" : "pause" }); setPaused(!paused); }}>{paused ? "Play" : "Pause"}</button>
            <button type="button" disabled={done} onClick={() => { if (!paused) { send({ demo: "command", do: "pause" }); setPaused(true); } send({ demo: "command", do: "step" }); }}>Step</button>
            <button type="button" onClick={() => open(sceneId, view)}>Restart</button>
            <Choice label="Speed" value={String(speed)} options={SPEEDS.map((n) => [String(n), `${n}×`])} onChange={(n) => { setSpeed(Number(n)); send({ demo: "command", do: "speed", speed: Number(n) }); }} />
          </div>
          <div className="demo-note" role="status">
            <strong>{scene.title}</strong>
            <span>{scene.note}</span>
            <em>{done ? "Done. The chat is yours now: type anything." : `${Math.min(progress.at + 1, progress.total)} of ${progress.total}: ${progress.label}`}{host && ` ${host}.`}</em>
          </div>
        </footer>
      </div>
    </main>
  );
}
