"use client";

// The pictures on a Clawdle canvas (TASK-2881), loaded once per canvas and
// asset and kept for the page's life: an asset id is the bytes' hash, so the
// same id is always the same picture. A picture that finishes loading bumps
// `version`, which is what makes the canvas repaint with it.

import { useCallback, useEffect, useState } from "react";
import { CLAWDLE_API } from "@/lib/clawdle/use-clawdle-canvas";
import type { ClawdleObject } from "@/lib/clawdle/model";

interface Entry {
  image: HTMLImageElement;
  ready: boolean;
  waiting: Set<() => void>;
}

const cache = new Map<string, Entry>();

export function assetUrl(canvasId: string, asset: string): string {
  return `${CLAWDLE_API}/${encodeURIComponent(canvasId)}/assets/${encodeURIComponent(asset)}`;
}

function load(canvasId: string, asset: string, onReady: () => void): Entry {
  const key = `${canvasId}/${asset}`;
  let entry = cache.get(key);
  if (!entry) {
    const image = new Image();
    const created: Entry = { image, ready: false, waiting: new Set() };
    image.decoding = "async";
    image.onload = () => {
      created.ready = true;
      for (const wake of Array.from(created.waiting)) wake();
      created.waiting.clear();
    };
    image.onerror = () => {
      // Forgotten, so a later paint asks again (the upload may still have been on its way).
      cache.delete(key);
      created.waiting.clear();
    };
    image.src = assetUrl(canvasId, asset);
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
    if (!canvasId || !wanted) return;
    let live = true;
    const wake = () => {
      if (live) setVersion((v) => v + 1);
    };
    for (const asset of wanted.split("|")) load(canvasId, asset, wake);
    return () => {
      live = false;
      for (const asset of wanted.split("|")) cache.get(`${canvasId}/${asset}`)?.waiting.delete(wake);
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

/** Waits for every picture `objects` name (an export draws them all, not placeholders). */
export async function loadCanvasImages(canvasId: string, objects: readonly ClawdleObject[]): Promise<(asset: string) => CanvasImageSource | null> {
  const assets = Array.from(new Set(objects.flatMap((o) => (o.type === "image" ? [o.asset] : []))));
  await Promise.all(
    assets.map(
      (asset) =>
        new Promise<void>((resolve) => {
          const entry = load(canvasId, asset, resolve);
          if (entry.ready) resolve();
          else entry.image.addEventListener("error", () => resolve(), { once: true });
        }),
    ),
  );
  return (asset) => {
    const entry = cache.get(`${canvasId}/${asset}`);
    return entry?.ready ? entry.image : null;
  };
}
