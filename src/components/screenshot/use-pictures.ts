"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { EditorImage } from "@/components/ScreenshotEditor";
import { blobToBitmap, resizeBitmap } from "@/components/screenshot/render";
import { MAX_IMAGE_SIDE, resizeDimensions } from "@/lib/screenshot/geometry";
import { type IncomingImage, subscribeImages, takeImage } from "@/lib/screenshot/session";

let imageSeq = 0;

function filesUrl(relPath: string): string {
  return `/setup-api/files/${relPath.split("/").map(encodeURIComponent).join("/")}`;
}

export async function fetchPicture(url: string): Promise<Blob> {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

/** A picture file as something the view can open; one over the limit is scaled to fit it. */
async function toEditorImage(blob: Blob, name: string | null): Promise<EditorImage> {
  let bitmap = await blobToBitmap(blob);
  let scaledDown = false;
  if (bitmap.width > MAX_IMAGE_SIDE || bitmap.height > MAX_IMAGE_SIDE) {
    bitmap = resizeBitmap(bitmap, resizeDimensions(bitmap, { width: bitmap.width }, true));
    scaledDown = true;
  }
  imageSeq += 1;
  return { id: imageSeq, bitmap, name, skipped: [], regionApplied: true, scaledDown };
}

/**
 * The picture that is open, and the ones that wait behind it. A picture nobody
 * has saved is never replaced behind the owner's back: the newcomer waits to be
 * asked for, and looking at it puts the unsaved one in the queue, not away.
 */
export function usePictures(onOpenFailed: () => void, /** A picture comes up, or the page does again: what was said before is over. */ onShow: () => void) {
  const [current, setCurrentState] = useState<EditorImage | null>(null);
  const currentRef = useRef<EditorImage | null>(null);
  const dirtyRef = useRef(false);
  const [queue, setQueue] = useState<EditorImage[]>([]);
  /** What is being opened: a saved picture's name, "" for a file from this device. */
  const [opening, setOpening] = useState<string | null>(null);
  const opens = useRef(0);

  const show = useCallback((image: EditorImage | null) => {
    dirtyRef.current = false;
    currentRef.current = image;
    onShow();
    setCurrentState(image);
  }, [onShow]);

  const receive = useCallback(
    (image: EditorImage) => {
      if (currentRef.current && dirtyRef.current) setQueue((waiting) => [...waiting, image]);
      else show(image);
    },
    [show],
  );

  const openBlob = useCallback(
    async (load: () => Promise<Blob>, name: string | null) => {
      const mine = ++opens.current;
      setOpening(name ?? "");
      try {
        const image = await toEditorImage(await load(), name);
        // Another one was asked for while this one was on its way: that is the one to show.
        if (mine === opens.current) receive(image);
      } catch {
        if (mine === opens.current) onOpenFailed();
      } finally {
        if (mine === opens.current) setOpening(null);
      }
    },
    [onOpenFailed, receive],
  );

  const accept = useCallback(
    (incoming: IncomingImage) => {
      if (incoming.kind === "capture") {
        imageSeq += 1;
        receive({
          id: imageSeq,
          bitmap: incoming.bitmap,
          name: null,
          skipped: incoming.skipped,
          regionApplied: incoming.regionApplied,
          scaledDown: false,
        });
      } else {
        void openBlob(() => fetchPicture(filesUrl(incoming.relPath)), incoming.name);
      }
    },
    [openBlob, receive],
  );

  // Whatever is waiting when the window opens, and whatever arrives while it is up.
  useEffect(() => {
    const pull = () => {
      const incoming = takeImage();
      if (incoming) accept(incoming);
    };
    pull();
    return subscribeImages(pull);
  }, [accept]);

  const onDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);

  /** Leaving a picture with another still waiting opens that one: it was taken on purpose, and going home would drop it unseen. */
  const leave = useCallback(() => {
    const [next, ...rest] = queue;
    setQueue(rest);
    show(next ?? null);
  }, [queue, show]);

  /** Look at the one that waits. The one on screen takes its place in the queue while it is not saved. */
  const showNext = useCallback(() => {
    const [next, ...rest] = queue;
    if (!next) return;
    setQueue(currentRef.current && dirtyRef.current ? [...rest, currentRef.current] : rest);
    show(next);
  }, [queue, show]);

  const dropNext = useCallback(() => setQueue((waiting) => waiting.slice(1)), []);

  return { current, waiting: queue.length, opening, openBlob, leave, showNext, dropNext, onDirtyChange };
}
