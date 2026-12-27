"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** A saved picture or video, as the box lists it. */
export interface SavedEntry {
  name: string;
  size: number;
  modified: number;
}

/**
 * One of the two folders of what was saved (Screenshots, Recordings): the
 * newest of it, asked again, and one of it deleted.
 *
 * Only the newest read sets the list or its error: an older one (overtaken, or
 * asked before something was deleted) would bring back what it saw. `again`
 * is whatever makes the list old: when it changes, the list is read anew.
 */
export function useSaved(api: string, mayBe: (name: unknown) => boolean, again: unknown) {
  const [files, setFiles] = useState<SavedEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  /** The box keeps them for its owner: asking again would change nothing. */
  const [notYours, setNotYours] = useState(false);
  const read = useRef(0);

  const load = useCallback(async () => {
    const mine = ++read.current;
    try {
      const response = await fetch(api, { cache: "no-store" });
      if (mine === read.current) setNotYours(response.status === 403);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await response.json()) as { files?: SavedEntry[] };
      if (mine !== read.current) return;
      setFiles(Array.isArray(data.files) ? data.files.filter((entry) => mayBe(entry?.name)) : []);
      setFailed(false);
    } catch {
      if (mine !== read.current) return;
      setFailed(true);
      setFiles((prev) => prev ?? []);
    }
  }, [api, mayBe]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, again]);

  /** True when it is gone, also when it was gone already. */
  const remove = useCallback(async (name: string): Promise<boolean> => {
    try {
      const response = await fetch(`${api}?name=${encodeURIComponent(name)}`, { method: "DELETE" });
      if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
      read.current += 1;
      setFiles((prev) => prev?.filter((entry) => entry.name !== name) ?? prev);
      return true;
    } catch {
      return false;
    }
  }, [api]);

  return { files, failed, notYours, load, remove };
}

export type Saved = ReturnType<typeof useSaved>;
