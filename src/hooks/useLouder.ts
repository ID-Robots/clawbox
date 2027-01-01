"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CallControls } from "@/hooks/useCall";
import { isCallLive } from "@/lib/call/call-state";
import { canRaiseVolume, raiseVolume } from "@/lib/call/louder";

/** The choice, kept in this browser for the calls to come. */
const ON_KEY = "clawbox-call-louder";
/** One the browser could not keep, as with its storage full or closed: it stands until the page goes. */
let unkept: boolean | null = null;
const readOn = () => {
  if (unkept !== null) return unkept;
  try { return localStorage.getItem(ON_KEY) === "1"; } catch { return false; }
};
const subscribe = (onChange: () => void) => {
  window.addEventListener(ON_KEY, onChange);
  return () => window.removeEventListener(ON_KEY, onChange);
};
const toggle = () => {
  const on = !readOn();
  try {
    localStorage.setItem(ON_KEY, on ? "1" : "0");
    unkept = null;
  } catch { unkept = on; }
  window.dispatchEvent(new Event(ON_KEY));
};

const isEarpiece = ({ label }: MediaDeviceInfo) => /earpiece/i.test(label);
const isSpeaker = ({ label }: MediaDeviceInfo) => /speaker/i.test(label) && !/ear/i.test(label);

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
  /** Tried once for each call: having the API does not mean that the browser opens it. */
  const [canRaise, setCanRaise] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { if (live) setCanRaise(canRaiseVolume()); }, [live]);
  const [speakerId, setSpeakerId] = useState<string | null>(null);
  useEffect(() => {
    if (!connected || typeof HTMLMediaElement === "undefined" || !("setSinkId" in HTMLMediaElement.prototype)) return;
    const devices = navigator.mediaDevices;
    let asked = 0;
    const look = () => {
      const mine = ++asked;
      devices?.enumerateDevices?.().then((list) => {
        if (mine !== asked) return;
        const outputs = list.filter((d) => d.kind === "audiooutput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
        const speaker = outputs.find(isSpeaker);
        // Anything else in the list may be headphones, and which one is in use is not told.
        setSpeakerId(speaker && outputs.some(isEarpiece) && outputs.every((d) => isSpeaker(d) || isEarpiece(d)) ? speaker.deviceId : null);
      }).catch(() => {
        // No list: what is plugged in now is not known, so more volume instead.
        if (mine === asked) setSpeakerId(null);
      });
    };
    look();
    // Headphones put in during the call.
    devices?.addEventListener?.("devicechange", look);
    return () => {
      asked++;
      devices?.removeEventListener?.("devicechange", look);
      // Headphones may be put in before the next call: it looks for itself.
      setSpeakerId(null);
    };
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
    const asBefore = raiseVolume(element);
    // Refused only now: then there is no button that says otherwise.
    if (!asBefore) setCanRaise(false);
    return asBefore ?? undefined;
  }, [on, live, output, speakerId]);

  return { available: speakerId !== null || canRaise, on, toggle };
}
