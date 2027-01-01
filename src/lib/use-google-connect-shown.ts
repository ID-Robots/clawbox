"use client";

import { useEffect, useState } from "react";

/** Whether this box shows the Google card (src/lib/google-connect-switch.ts). Asked each time `ask` turns true, again while the box gives no answer; no until it says yes. */
export function useGoogleConnectShown(ask: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!ask) return;
    let alive = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const body: { shown?: unknown } | null = await fetch("/setup-api/google/connect", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);
      if (!alive) return;
      // Without an answer a connected account would have no card, and so no Disconnect.
      if (typeof body?.shown === "boolean") setShown(body.shown);
      else again = setTimeout(read, 3000);
    };
    void read();
    return () => {
      alive = false;
      clearTimeout(again);
      setShown(false); // The next search asks afresh: the account may be gone by then.
    };
  }, [ask]);
  return shown;
}
