"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CallControls } from "@/hooks/useCall";
import { isCallLive } from "@/lib/call/call-state";
import { canRaiseVolume, raiseVolume } from "@/lib/call/louder";

/** The choice, kept in this browser for the calls to come. */
const ON_KEY = "clawbox-call-louder";
/** Where the browser keeps nothing it stands until the page goes. */
let unkept = false;
const readOn = () => { try { return localStorage.getItem(ON_KEY) === "1"; } catch { return unkept; } };
const subscribe = (onChange: () => void) => {
  window.addEventListener(ON_KEY, onChange);
  return () => window.removeEventListener(ON_KEY, onChange);
};
const toggle = () => {
  unkept = !readOn();
  try { localStorage.setItem(ON_KEY, unkept ? "1" : "0"); } catch { /* private window */ }
  window.dispatchEvent(new Event(ON_KEY));
};

type Output = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };

/**
 * The Louder button of a call: the loudspeaker where the browser names it beside
 * the phone's earpiece and can send the sound there, more volume everywhere
 * else. Never from headphones to a loudspeaker: that is not what was asked for.
 */
export function useLouder({ state: { phase }, output }: Pick<CallControls, "state" | "output">) {
  const on = useSyncExternalStore(subscribe, readOn, () => false);
  const live = isCallLive(phase);
  // The names of the outputs are there once the microphone was allowed.
  const connected = live && phase !== "connecting";
  const [speakerId, setSpeakerId] = useState<string | null>(null);
  useEffect(() => {
    if (!connected || typeof HTMLMediaElement === "undefined" || !("setSinkId" in HTMLMediaElement.prototype)) return;
    let gone = false;
    navigator.mediaDevices?.enumerateDevices?.().then((devices) => {
      if (gone) return;
      const outputs = devices.filter((d) => d.kind === "audiooutput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
      const speaker = outputs.find((d) => /speaker/i.test(d.label) && !/ear/i.test(d.label));
      setSpeakerId(speaker && outputs.some((d) => /earpiece/i.test(d.label)) ? speaker.deviceId : null);
    }).catch(() => { /* no list: more volume, then */ });
    return () => { gone = true; };
  }, [connected]);

  /** One change of the output after another: pressed quickly, an earlier one must not land last. */
  const sink = useRef(Promise.resolve());
  useEffect(() => {
    // Every call has a sound element of its own.
    const element: Output | null = on && live ? output() : null;
    if (!element) return;
    if (speakerId && element.setSinkId) {
      let gone = false;
      const send = (id: string) => { sink.current = sink.current.then(() => element.setSinkId!(id)).catch(() => { if (!gone) setSpeakerId(null); }); };
      send(speakerId);
      return () => { gone = true; send(""); };
    }
    return canRaiseVolume() ? raiseVolume(element) : undefined;
  }, [on, live, output, speakerId]);

  return { available: speakerId !== null || canRaiseVolume(), on, toggle };
}
