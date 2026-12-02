import { useEffect, useState } from "react";
import { formatRecordingClock } from "@/lib/chat-voice-input";

/**
 * How long the screen recording has run, as `m:ss`, for whatever shows it
 * (the desktop's indicator, the Screenshot window's Stop button). Ticks once
 * a second while `startedAt` (the recorder's `performance.now()` start) is
 * set, and not at all otherwise.
 */
export function useRecordingClock(startedAt: number | null): string {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (startedAt === null) return;
    const timer = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return formatRecordingClock(startedAt === null ? 0 : now - startedAt);
}
