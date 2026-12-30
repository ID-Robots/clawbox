"use client";

import { useState, type DragEvent } from "react";
import { canMoveInto } from "@/lib/files-selection";
import { entryId, type FileEntry } from "./model";
import type { Actions } from "./use-actions";
import type { Folder } from "./use-folder";

/** What a Files item carries while it is dragged: its browse-relative path(s), as JSON. */
const FILES_DRAG_TYPE = "application/x-clawbox-files";

/**
 * The paths being dragged right now, readable by EVERY Files window. A drop
 * target has to answer "can these land here?" during `dragover`, when the
 * browser lets it see the drag's types but not its data — and the drag may
 * have started in another Files window on the same desktop.
 */
let activeDragPaths: string[] | null = null;

function parseDragPaths(raw: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((p) => typeof p === "string") ? parsed as string[] : null;
  } catch {
    return null;
  }
}

const dragTypes = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []);
/** An item being dragged inside the desktop, from this Files window or another. */
const isItemDrag = (e: DragEvent) => dragTypes(e).includes(FILES_DRAG_TYPE);
/** Files dragged in from the owner's computer. */
const isUploadDrag = (e: DragEvent) => !isItemDrag(e) && dragTypes(e).includes("Files");

// The whole window keeps its drags to itself. The desktop under it has a
// drop zone of its own that saves to Downloads: left to bubble, a file let
// go on a folder here went to BOTH places, and the desktop's "saved to
// Downloads" overlay covered the window while it was dragged. What no target
// in the window took (the toolbar, the sidebar's heading) is refused rather
// than left to the browser, which would open the file in place of the desktop.
export const shieldDrag = (e: DragEvent) => {
  if (!isItemDrag(e) && !dragTypes(e).includes("Files")) return;
  e.stopPropagation();
  if ((e.type === "dragover" || e.type === "drop") && !e.defaultPrevented) {
    e.preventDefault();
    if (e.type === "dragover") e.dataTransfer.dropEffect = "none";
  }
};

/** Dragging items about, and files in from the owner's computer. */
export function useDrops(folder: Folder, actions: Actions) {
  const { selection, setSelection, chosen, relPath } = folder;
  // The folder a drag is over — an item, a crumb or a sidebar place.
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  // The folder on screen: files from the computer upload into it. An item
  // dragged around inside it is not a drop here — it is already here.
  const zone = {
    onDragOver: (e: DragEvent) => {
      if (isItemDrag(e)) return;
      e.preventDefault();
      setDragOver(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setDragOver(false);
    },
    onDrop: (e: DragEvent) => {
      if (isItemDrag(e)) return;
      e.preventDefault();
      setDragOver(false);
      void actions.upload(e.dataTransfer.files);
    },
  };

  // An item picks up the whole selection when it is part of one, else itself.
  const item = {
    onDragStart: (e: DragEvent, entry: FileEntry) => {
      const id = entryId(entry);
      const dragging = selection.ids.has(id) ? chosen : [entry];
      if (!selection.ids.has(id)) setSelection({ ids: new Set([id]), anchor: id });
      const paths = dragging.map(relPath);
      activeDragPaths = paths;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData(FILES_DRAG_TYPE, JSON.stringify(paths));
    },
    onDragEnd: () => {
      activeDragPaths = null;
      setDropTarget(null);
    },
  };

  /**
   * What makes `dest` a place to drop on — a folder in the listing, a crumb,
   * a sidebar place. Items dragged here MOVE into it (never into themselves,
   * never onto the folder they are already in: those are not drop targets at
   * all); files from the computer UPLOAD into it.
   */
  const into = (dest: string) => ({
    onDragOver: (e: DragEvent) => {
      if (isItemDrag(e)) {
        if (!activeDragPaths || !canMoveInto(activeDragPaths, dest)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
      } else if (isUploadDrag(e)) {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "copy";
        setDragOver(false);
      } else {
        return;
      }
      if (dropTarget !== dest) setDropTarget(dest);
    },
    onDragLeave: (e: DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setDropTarget((current) => (current === dest ? null : current));
    },
    onDrop: (e: DragEvent) => {
      const isItem = isItemDrag(e);
      if (!isItem && !isUploadDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setDropTarget(null);
      setDragOver(false);
      if (isItem) {
        const paths = parseDragPaths(e.dataTransfer.getData(FILES_DRAG_TYPE)) ?? activeDragPaths ?? [];
        activeDragPaths = null;
        if (paths.length > 0) void actions.move(paths, dest);
      } else {
        void actions.upload(e.dataTransfer.files, dest);
      }
    },
  });

  return { zone, item, into, dropTarget, /** Files from the computer are over the folder itself. */ over: dragOver && dropTarget === null };
}
export type Drops = ReturnType<typeof useDrops>;
