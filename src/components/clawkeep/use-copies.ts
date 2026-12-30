"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { jsonOrError } from "../clawkeep-ui";
import { useT } from "@/lib/i18n";
import { failureText, type CloudSnapshot } from "./model";

const post = (path: string, body: unknown) => fetch(`/setup-api/clawkeep/snapshots/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** The copies in the owner's space: read when their page opens, and again after every change. */
export function useCopies(onError: (message: string | null) => void) {
  const { t } = useT();
  const [copies, setCopies] = useState<CloudSnapshot[] | null>(null);
  // The list itself did not come: said in its place, with a way to ask again.
  const [failed, setFailed] = useState<string | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async () => {
    try {
      const data = await jsonOrError<{ snapshots: CloudSnapshot[] }>(await fetch("/setup-api/clawkeep/snapshots", { cache: "no-store" }));
      if (alive.current) { setCopies(data.snapshots); setFailed(null); }
    } catch (e) {
      if (alive.current) setFailed((e as Error).message);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  /** One change to one copy; the list is read again when it worked. */
  const change = useCallback(async (name: string, path: string, body: unknown): Promise<boolean> => {
    setBusyName(name);
    onError(null);
    try {
      await jsonOrError(await post(path, body));
      await load();
      return true;
    } catch (e) {
      onError(failureText(e, t));
      return false;
    } finally {
      if (alive.current) setBusyName(null);
    }
  }, [load, onError, t]);

  return {
    copies, failed, busyName, load,
    // An empty name takes the copy back to its date.
    rename: (name: string, label: string) => change(name, "label", { name, label }),
    protect: (name: string, locked: boolean) => change(name, "lock", { name, locked }),
    remove: (name: string) => change(name, "delete", { name }),
  };
}
