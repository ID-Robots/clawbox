"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import ChatApp from "@/components/ChatApp";
import ChatPopup from "@/components/ChatPopup";
import { DemoBox, demoBrowser, installDemoBox } from "@/lib/chat-demo/backend";
import { Director } from "@/lib/chat-demo/director";
import { isDemoMessage, readDemoView, type DemoReport, type DemoView } from "@/lib/chat-demo/protocol";
import { improvise, sceneById, sceneFits } from "@/lib/chat-demo/scenes";
import type { ReplySuggestionSource } from "@/lib/chat-reply-suggestions";
import { I18nProvider } from "@/lib/i18n";
import { writeChatTheme } from "@/lib/chat-theme";

interface Stage { view: DemoView; run: string; director: Director; box: DemoBox; fits: boolean; replies: ReplySuggestionSource | undefined; }
let staged: Stage | null = null;

/**
 * Everything the chat reads as it mounts is in place before it does: the fake
 * box, the storage, the theme and the language. Once per document — the console
 * reloads the frame for a new scene, so nothing of the last one is left.
 */
function stage(): Stage | null {
  if (typeof window === "undefined") return null;
  if (staged) return staged;
  const params = new URLSearchParams(window.location.search);
  const view = readDemoView(params);
  const run = params.get("run") ?? "0";
  const scene = sceneById(params.get("scene"));
  const box = new DemoBox(view.harness);
  demoBrowser.microphone = "granted";
  demoBrowser.autoplay = true;
  installDemoBox(box);
  document.documentElement.dataset.demoLocale = scene.locale ?? view.locale;
  writeChatTheme(view.theme);
  window.localStorage.setItem("clawbox-chat-size", JSON.stringify({ w: 560, h: 720 }));
  scene.prepare?.(box);
  const post = (message: DemoReport) => window.parent.postMessage(message, window.location.origin);
  const director = new Director(box, scene, (at, label, state) => {
    document.documentElement.dataset.demoState = state;
    post({ demo: "report", scene: scene.id, run, at, total: scene.steps.length, label, state });
  }, improvise);
  director.speed = Math.max(0.25, Number(params.get("speed")) || 1);
  box.onHost = (text) => post({ demo: "host", run, text });
  (window as unknown as { __demoBox: DemoBox }).__demoBox = box;
  staged = { view, run, director, box, fits: sceneFits(scene, view), replies: scene.book && box.replies };
  return staged;
}

const never = () => () => undefined;

export default function DemoStage() {
  const ready = useSyncExternalStore(never, () => true, () => false);
  return ready ? <Set /> : null;
}

function Set() {
  const [now] = useState(stage);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    if (!now) return;
    const { director } = now;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || !isDemoMessage(event.data) || event.data.demo !== "command") return;
      if (event.data.do === "speed") director.speed = event.data.speed;
      else if (event.data.do === "step") director.step();
      else director.setPaused(event.data.do === "pause");
    };
    window.addEventListener("message", onMessage);
    const ready: DemoReport = { demo: "ready", run: now.run };
    window.parent.postMessage(ready, window.location.origin);
    // After the first paint, so the scene opens on a chat that is there.
    const start = setTimeout(() => { if (now.fits) void director.play(); }, 350);
    return () => { clearTimeout(start); window.removeEventListener("message", onMessage); };
  }, [now]);

  // Closed: the desktop's mascot would open it again.
  useEffect(() => {
    if (open) return;
    const again = setTimeout(() => setOpen(true), 900);
    return () => clearTimeout(again);
  }, [open]);

  if (!now) return null;
  const phone = now.view.surface === "phone";
  return (
    <I18nProvider>
      <div data-testid="demo-stage" style={{ position: "fixed", inset: 0, overflow: "hidden", background: "var(--bg-deep)" }}>
        {now.view.surface === "page" ? <ChatApp replySuggestions={now.replies} /> : (
          <>
            {!phone && <div aria-hidden="true" style={{ position: "absolute", inset: 0, background: "center / cover url(/clawbox-wallpaper.jpeg)" }} />}
            <ChatPopup isOpen={open} onClose={() => setOpen(false)} mobile={phone} mascotX={50} replySuggestions={now.replies} />
          </>
        )}
      </div>
    </I18nProvider>
  );
}
