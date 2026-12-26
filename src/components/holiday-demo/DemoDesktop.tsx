"use client";

import { useEffect, useRef, useState, type ComponentType } from "react";
import { DemoBox, demoBrowser } from "@/lib/chat-demo/backend";
import { Director } from "@/lib/chat-demo/director";
import { mockWindowFor } from "@/components/desk-mockup/MockWindow";
import { settingsBox } from "@/lib/holiday-demo/settings-box";
import { appBoxes } from "@/lib/holiday-demo/app-boxes";
import { setPageReplySource } from "@/lib/chat-reply-suggestions";
import { resolveChatTheme, useChatTheme, writeChatTheme } from "@/lib/chat-theme";
import { setMockOwnWindow, setMockWindowContent } from "@/lib/desktop-style";
import { askedToOpen, demoScene, type DemoAsk, type DemoDress, type DemoProgress } from "@/lib/holiday-demo/protocol";
import { FREE, layOut, talker } from "@/lib/holiday-demo/talk";
import { dispatchOpenApp, dispatchOpenChat, dispatchOpenSettingsSection } from "@/lib/ui-events";
import { installOneBox } from "./one-box";
import SystemUpdateApp from "@/components/SystemUpdateApp";
import { OnePage } from "@/components/kit";
import "@/components/settings/settings.css";
import { todayApp } from "./DemoApp";
import DemoSettings from "./DemoSettings";
import "@/components/desk-mockup/mockup.css";
import "./demo-phone.css";
import "./calm.css";

interface DemoDesktopProps {
  ask: DemoAsk;
  dress: DemoDress;
  onProgress: (progress: DemoProgress) => void;
  /** The chat's own appearance menu moved the theme: the desktop goes with it. */
  onTheme: (theme: DemoDress["theme"]) => void;
}

let raised: { box: DemoBox; director: Director; tell: { progress: (p: DemoProgress) => void } } | null = null;

/** The pretend box and the scene on it: once per document, before one line of the desktop's code runs. */
function raise(ask: DemoAsk) {
  if (raised) return raised;
  const scene = demoScene(ask.scene) ?? FREE;
  const locale = ask.lang ?? scene.locale ?? "en";
  const harness = ask.engine ?? scene.harness ?? "openclaw";
  const box = new DemoBox(harness);
  demoBrowser.microphone = "granted";
  demoBrowser.autoplay = true;
  // Every app is the real one, on the pretend box: Settings and the other apps have their own. While a scene plays, the scene's box is the one that is right.
  const free = scene === FREE;
  const who = { person: ask.who ?? "owner", locale, harness, monitors: ask.monitors === "2" } as const;
  installOneBox(box, locale, free ? settingsBox({ ...who, state: ask.box === "new" || !ask.box ? "calm" : ask.box }) : undefined, free ? appBoxes({ ...who, state: ask.box ?? "calm" }) : undefined);
  document.documentElement.dataset.demoLocale = locale;
  writeChatTheme(ask.theme);
  setMockWindowContent((app, settings, own = {}) => {
    if (app.type === "settings" && settings) return <DemoSettings ui={settings} />;
    if (app.type === "coding-planner") return todayApp(app.type, own);
    // While a scene plays the windows hold samples; the capture layer is no window.
    if (!free) return app.type === "screenshot_overlay" ? null : mockWindowFor(app);
    if (!own.pack) return todayApp(app.type, own);
    // Opened under "Today", still open in the new look, where it is a page of Settings.
    return app.type === "system_update" ? <OnePage label="System Update"><SystemUpdateApp embedded /></OnePage> : null;
  });
  setPageReplySource(box.replies);
  layOut(box);
  scene.prepare?.(box);
  const tell = { progress: (progress: DemoProgress) => void progress };
  const director = new Director(box, scene, (at, label, state) => {
    document.documentElement.dataset.demoState = state;
    tell.progress({ at, total: scene.steps.length, label, state });
  }, talker(locale === "bg" ? "bg" : "en"));
  // For the check runs, as on the chat's own demo.
  director.speed = Math.max(0.25, Number(new URLSearchParams(window.location.search).get("speed")) || 1);
  (window as unknown as { __demoBox: DemoBox }).__demoBox = box;
  raised = { box, director, tell };
  return raised;
}

const chatIsOpen = () => { const chat = document.querySelector<HTMLElement>('[data-testid="chat-popup"]'); return !!chat && getComputedStyle(chat).opacity !== "0"; };

/** A scene is about the chat, so the desktop opens it, the way another app on it would. */
async function openChat(): Promise<void> {
  for (let i = 0; i < 100 && !chatIsOpen(); i++) {
    if (document.querySelector('[data-testid="desktop-surface"]')) dispatchOpenChat();
    await new Promise((go) => setTimeout(go, 150));
  }
}

/** `?open=` in the address: that page of Settings, or that app, once the desktop is up. `?app=`: that app. */
async function openAsked(ask: DemoAsk): Promise<void> {
  const { section, app } = askedToOpen(ask);
  for (let i = 0; i < 100 && !document.querySelector('[data-testid="desktop-surface"]'); i++) await new Promise((go) => setTimeout(go, 100));
  if (section) dispatchOpenSettingsSection(section);
  // An app from the Store is known only once the box has said what is on it: asked again until its window is there.
  const up = () => document.querySelector('[data-desk-part="window"], [data-testid="mobile-app-window"]');
  // Its icon's name will do: the desktop itself says `installed-` before it, and hears nothing in a name it does not know.
  const names = !app || app.startsWith("installed-") ? [app] : [app, `installed-${app}`];
  for (let i = 0; app && i < 60 && !up(); i++) { for (const name of names) if (name && !up()) dispatchOpenApp(name); await new Promise((go) => setTimeout(go, app.startsWith("installed-") ? 250 : 1500)); }
}

/**
 * The REAL desktop (src/app/page.tsx) with the REAL chat in it, over one
 * pretend box. The box is up first and the desktop's code is loaded after it.
 */
export default function DemoDesktop({ ask, dress, onProgress, onTheme }: DemoDesktopProps) {
  const [Desktop, setDesktop] = useState<ComponentType | null>(null);
  const [dressUp, setDressUp] = useState<((dress: DemoDress) => void) | null>(null);
  const first = useRef(ask);
  const tell = useRef(onProgress);
  useEffect(() => { tell.current = onProgress; }, [onProgress]);

  useEffect(() => {
    let live = true;
    const { director, tell: teller } = raise(first.current);
    teller.progress = (progress) => tell.current(progress);
    void (async () => {
      const pack = await import("@/components/desk/pack");
      const apply = ({ look, theme, wall }: DemoDress) => {
        // Calm belongs to the new look; every other look keeps its own picture, whatever stands in the bar.
        document.documentElement.dataset.demoWall = look === "classic" ? wall : "current";
        setMockOwnWindow(() => look === "current");
        pack.activateDesktopStyle(look === "current" ? null : { style: look, theme });
        writeChatTheme(theme);
      };
      apply(first.current);
      const { default: Page } = await import("@/app/page");
      if (!live) return;
      setDressUp(() => apply);
      setDesktop(() => Page);
      if (first.current.scene) await openChat();
      else if (first.current.open || first.current.app) void openAsked(first.current);
      if (live) void director.play();
    })();
    return () => { live = false; };
  }, []);

  const { look, theme, wall } = dress;
  useEffect(() => { dressUp?.({ look, theme, wall }); }, [dressUp, look, theme, wall]);
  const [chosen] = useChatTheme();
  const shown = Desktop ? resolveChatTheme(chosen) : null;
  const wanted = useRef(theme);
  useEffect(() => { wanted.current = theme; }, [theme]);
  const report = useRef(onTheme);
  useEffect(() => { report.current = onTheme; }, [onTheme]);
  useEffect(() => { if (shown && shown !== wanted.current) report.current(shown); }, [shown]);

  return Desktop ? <Desktop /> : <div style={{ height: "100dvh", background: look === "current" ? "#111827" : theme === "light" ? "#f7f5ef" : "#1a1918" }} />;
}
