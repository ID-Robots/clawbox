"use client";

import { useEffect, useState, type ComponentType } from "react";
import { parseDesktopStyle, setMockWindowContent, type DesktopStyleChoice } from "@/lib/desktop-style";
import { SCENARIOS, installMockBox, type Scenario } from "./mock-box";
import { mockWindowFor } from "./MockWindow";
import "./mockup.css";

/** What the bar around the desktop tells it (same origin only). */
export interface MockupCommand {
  desktopMockup: { style: string; plain: boolean; sound: boolean };
}

/**
 * The REAL desktop (src/app/page.tsx) over a pretend box. The box is put in
 * front of the page first and the desktop's code is loaded after it, so not
 * one request of the desktop's can go out.
 */
export default function ShellMock() {
  const [Desktop, setDesktop] = useState<ComponentType | null>(null);
  useEffect(() => {
    let live = true;
    let off = () => {};
    const params = new URLSearchParams(location.search);
    const scenario: Scenario = SCENARIOS.find((s) => s === params.get("scenario")) ?? "calm";
    installMockBox(scenario);
    setMockWindowContent(mockWindowFor);
    void (async () => {
      const pack = await import("@/components/desk/pack");
      const apply = (choice: DesktopStyleChoice | null, plain: boolean, sound: boolean) => {
        pack.activateDesktopStyle(choice);
        pack.setDeskSound(sound);
        document.documentElement.toggleAttribute("data-desk-plain", plain);
      };
      apply(parseDesktopStyle(params.get("style")), params.get("ground") === "plain", params.get("sound") === "1");
      const onMessage = (e: MessageEvent) => {
        const said = e.origin === location.origin ? (e.data as Partial<MockupCommand> | null)?.desktopMockup : undefined;
        if (said) apply(parseDesktopStyle(said.style), said.plain, said.sound);
      };
      window.addEventListener("message", onMessage);
      off = () => window.removeEventListener("message", onMessage);
      const { default: Page } = await import("@/app/page");
      if (live) setDesktop(() => Page);
    })();
    return () => { live = false; off(); };
  }, []);
  return Desktop ? <Desktop /> : <div style={{ height: "100dvh", background: "#111827" }} />;
}
