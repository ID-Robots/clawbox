"use client";

// The pictures on a Clawdle canvas (TASK-2881), loaded once per canvas and
// asset and kept while a view of that canvas is open: an asset id is the
// bytes' hash, so the same id is always the same picture. A picture that
// finishes loading bumps `version`, which is what makes the canvas repaint
// with it. One that fails is asked for again a few times while it is still
// on screen; when the last view of a canvas closes, its pictures go.

import { useCallback, useEffect, useState } from "react";
import { CLAWDLE_API } from "@/lib/clawdle/use-clawdle-canvas";
import type { ClawdleObject } from "@/lib/clawdle/model";

interface Entry {
  image: HTMLImageElement;
  ready: boolean;
  waiting: Set<() => void>;
  /** Loads tried so far. */
  tries: number;
  /** The next try of a failed load, while one is due. */
  retry: ReturnType<typeof setTimeout> | null;
  /** Exports waiting for it: its next try is kept for them when the last view closes. */
  exporting: number;
}

const cache = new Map<string, Entry>();
/** How many open views show each canvas. */
const viewers = new Map<string, number>();

/** Tries of a failed picture while a view still waits for it, the next one RETRY_MS × tries later. */
export const ASSET_MAX_TRIES = 3;
export const ASSET_RETRY_MS = 1_500;

export function assetUrl(canvasId: string, asset: string): string {
  return `${CLAWDLE_API}/${encodeURIComponent(canvasId)}/assets/${encodeURIComponent(asset)}`;
}

function forget(key: string, entry: Entry): void {
  if (entry.retry) clearTimeout(entry.retry);
  entry.retry = null;
  if (cache.get(key) === entry) cache.delete(key);
}

function load(canvasId: string, asset: string, onReady: () => void): Entry {
  const key = `${canvasId}/${asset}`;
  let entry = cache.get(key);
  if (!entry) {
    const image = new Image();
    const url = assetUrl(canvasId, asset);
    const created: Entry = { image, ready: false, waiting: new Set(), tries: 1, retry: null, exporting: 0 };
    image.decoding = "async";
    image.onload = () => {
      created.ready = true;
      for (const wake of Array.from(created.waiting)) wake();
      created.waiting.clear();
    };
    image.onerror = () => {
      // The upload may still have been on its way: asked again while a view waits, a few times.
      if (created.tries < ASSET_MAX_TRIES && created.waiting.size > 0 && cache.get(key) === created) {
        created.retry = setTimeout(() => {
          created.retry = null;
          created.tries += 1;
          image.src = url;
        }, ASSET_RETRY_MS * created.tries);
        return;
      }
      // Forgotten, so a later paint asks again.
      forget(key, created);
      created.waiting.clear();
    };
    image.src = url;
    cache.set(key, created);
    entry = created;
  }
  if (!entry.ready) entry.waiting.add(onReady);
  return entry;
}

/** The pictures `objects` name, as something a canvas can draw; null while one is loading. */
export function useCanvasImages(canvasId: string | null, objects: readonly ClawdleObject[] | undefined) {
  const [version, setVersion] = useState(0);
  const assets = (objects ?? []).filter((o) => o.type === "image").map((o) => (o.type === "image" ? o.asset : ""));
  const wanted = assets.join("|");

  useEffect(() => {
    if (!canvasId) return;
    viewers.set(canvasId, (viewers.get(canvasId) ?? 0) + 1);
    return () => {
      const left = (viewers.get(canvasId) ?? 1) - 1;
      if (left > 0) {
        viewers.set(canvasId, left);
        return;
      }
      // The last view of this canvas closed: its pictures are not kept for the page's life.
      viewers.delete(canvasId);
      for (const [key, entry] of Array.from(cache)) {
        if (!key.startsWith(`${canvasId}/`)) continue;
        // An export still waiting keeps the picture's next try; it is only taken out of the cache.
        if (entry.exporting > 0) cache.delete(key);
        else forget(key, entry);
      }
    };
  }, [canvasId]);

  useEffect(() => {
    if (!canvasId || !wanted) return;
    let live = true;
    const wake = () => {
      if (live) setVersion((v) => v + 1);
    };
    for (const asset of wanted.split("|")) load(canvasId, asset, wake);
    return () => {
      live = false;
      for (const asset of wanted.split("|")) {
        const key = `${canvasId}/${asset}`;
        const entry = cache.get(key);
        if (!entry) continue;
        entry.waiting.delete(wake);
        // Nobody waits for a failed picture any more: its next try is not made.
        if (entry.retry && entry.waiting.size === 0) forget(key, entry);
      }
    };
  }, [canvasId, wanted]);

  const imageFor = useCallback(
    (asset: string): CanvasImageSource | null => {
      if (!canvasId) return null;
      const entry = cache.get(`${canvasId}/${asset}`);
      return entry?.ready ? entry.image : null;
    },
    // `version` is what changes when a picture arrives: a new function then makes the paint run again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canvasId, version],
  );

  return { imageFor, version };
}

/**
 * Waits for every picture `objects` name (an export draws them all, not
 * placeholders); rejects when one cannot be loaded, so the export says it
 * failed rather than saving a gray box where a picture was.
 */
export async function loadCanvasImages(canvasId: string, objects: readonly ClawdleObject[]): Promise<(asset: string) => CanvasImageSource | null> {
  const assets = Array.from(new Set(objects.flatMap((o) => (o.type === "image" ? [o.asset] : []))));
  // Held here, so a view closing during the export does not take them from it.
  const held = new Map<string, Entry>();
  try {
    await Promise.all(
      assets.map(
        (asset) =>
          new Promise<void>((resolve, reject) => {
            const entry = load(canvasId, asset, resolve);
            held.set(asset, entry);
            entry.exporting += 1;
            if (entry.ready) resolve();
            else {
              entry.image.addEventListener("error", () => {
                entry.waiting.delete(resolve);
                reject(new Error(`picture ${asset} did not load`));
              }, { once: true });
            }
          }),
      ),
    );
  } finally {
    for (const entry of held.values()) entry.exporting -= 1;
  }
  return (asset) => {
    const entry = held.get(asset);
    return entry?.ready ? entry.image : null;
  };
}
