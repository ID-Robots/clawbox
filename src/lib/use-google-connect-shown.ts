"use client";

import { useEffect, useState } from "react";

/** Whether this box shows the Google card (src/lib/google-connect-switch.ts). Asked each time `ask` turns true; no until the box says yes. */
export function useGoogleConnectShown(ask: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!ask) return;
    let alive = true;
    fetch("/setup-api/google/connect", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { shown?: unknown } | null) => { if (alive && typeof body?.shown === "boolean") setShown(body.shown); })
      .catch(() => { /* No answer changes nothing. */ });
    return () => { alive = false; };
  }, [ask]);
  return shown;
}
