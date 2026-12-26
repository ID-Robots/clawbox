"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { isDemoWord, readAsk, type DemoWord } from "@/lib/holiday-demo/protocol";
import DemoDesktop from "./DemoDesktop";

const never = () => () => undefined;
const say = (word: DemoWord) => window.parent.postMessage(word, window.location.origin);

/** The desktop inside the page's frame: it takes its look from the bar over it, and reports to it. */
export default function FramedDesktop() {
  const here = useSyncExternalStore(never, () => true, () => false);
  return here ? <Framed /> : null;
}

function Framed() {
  const [ask] = useState(() => readAsk(new URLSearchParams(window.location.search)));
  const [dress, setDress] = useState({ look: ask.look, theme: ask.theme, wall: ask.wall });
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin === window.location.origin && isDemoWord(event.data) && event.data.holiday === "dress") setDress(event.data.dress);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  return (
    <DemoDesktop
      ask={ask}
      dress={dress}
      onProgress={useCallback((progress) => say({ holiday: "progress", run: ask.run, progress }), [ask.run])}
      onTheme={useCallback((theme) => say({ holiday: "theme", theme }), [])}
    />
  );
}
