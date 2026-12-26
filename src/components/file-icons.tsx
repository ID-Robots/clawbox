/**
 * The Files app's icons and sizes, shared with the Coding Agent's project
 * explorer so a folder looks the same in both — one map, not a second copy
 * that drifts a colour at a time.
 */

import DeskGlyph from "@/components/DeskGlyph";

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot !== -1 ? name.slice(dot + 1).toLowerCase() : "";
}

export function formatSize(bytes: number | null): string {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** One table for the whole desktop: the workspace tree draws up to 500 rows
 *  from it and the Files app one per entry, so it is built once. */
const EXTENSION_ICONS: Record<string, { icon: string; color: string }> = {
  pdf: { icon: "picture_as_pdf", color: "var(--q-brick, #ef4444)" },
  doc: { icon: "article", color: "var(--q-teal, #3b82f6)" },
  docx: { icon: "article", color: "var(--q-teal, #3b82f6)" },
  xls: { icon: "table_chart", color: "var(--q-moss, #22c55e)" },
  xlsx: { icon: "table_chart", color: "var(--q-moss, #22c55e)" },
  ppt: { icon: "slideshow", color: "var(--q-ochre, #f59e0b)" },
  pptx: { icon: "slideshow", color: "var(--q-ochre, #f59e0b)" },
  txt: { icon: "text_snippet", color: "var(--q-stone, #9ca3af)" },
  md: { icon: "text_snippet", color: "var(--q-stone, #9ca3af)" },
  csv: { icon: "table_chart", color: "var(--q-moss, #22c55e)" },
  jpg: { icon: "image", color: "var(--q-olive, #a855f7)" },
  jpeg: { icon: "image", color: "var(--q-olive, #a855f7)" },
  png: { icon: "image", color: "var(--q-olive, #a855f7)" },
  gif: { icon: "image", color: "var(--q-olive, #a855f7)" },
  svg: { icon: "image", color: "var(--q-olive, #a855f7)" },
  webp: { icon: "image", color: "var(--q-olive, #a855f7)" },
  mp4: { icon: "movie", color: "var(--q-clay, #ec4899)" },
  mov: { icon: "movie", color: "var(--q-clay, #ec4899)" },
  avi: { icon: "movie", color: "var(--q-clay, #ec4899)" },
  mkv: { icon: "movie", color: "var(--q-clay, #ec4899)" },
  mp3: { icon: "music_note", color: "var(--q-sand, #06b6d4)" },
  wav: { icon: "music_note", color: "var(--q-sand, #06b6d4)" },
  flac: { icon: "music_note", color: "var(--q-sand, #06b6d4)" },
  zip: { icon: "folder_zip", color: "var(--q-ochre, #f59e0b)" },
  tar: { icon: "folder_zip", color: "var(--q-ochre, #f59e0b)" },
  gz: { icon: "folder_zip", color: "var(--q-ochre, #f59e0b)" },
  rar: { icon: "folder_zip", color: "var(--q-ochre, #f59e0b)" },
  js: { icon: "code", color: "var(--q-ochre, #facc15)" },
  jsx: { icon: "code", color: "var(--q-ochre, #facc15)" },
  mjs: { icon: "code", color: "var(--q-ochre, #facc15)" },
  ts: { icon: "code", color: "var(--q-teal, #3b82f6)" },
  tsx: { icon: "code", color: "var(--q-teal, #3b82f6)" },
  py: { icon: "code", color: "var(--q-moss, #22c55e)" },
  html: { icon: "code", color: "var(--q-clay, #f97316)" },
  css: { icon: "code", color: "var(--q-teal, #38bdf8)" },
  json: { icon: "data_object", color: "var(--q-ochre, #f59e0b)" },
  yaml: { icon: "settings", color: "var(--q-stone, #9ca3af)" },
  yml: { icon: "settings", color: "var(--q-stone, #9ca3af)" },
  sh: { icon: "terminal", color: "var(--q-moss, #22c55e)" },
  bash: { icon: "terminal", color: "var(--q-moss, #22c55e)" },
};

const DEFAULT_ICON = { icon: "draft", color: "var(--q-stone, #6b7280)" };
const FOLDER_ICON = { icon: "folder", color: "var(--q-sand, #f97316)" };

export function fileIcon(name: string, type: "file" | "directory"): { icon: string; color: string } {
  if (type === "directory") return FOLDER_ICON;
  return EXTENSION_ICONS[fileExtension(name)] ?? DEFAULT_ICON;
}

export function Icon({ name, size = 20, color, className = "", ariaLabel }: { name: string; size?: number; color?: string; className?: string; ariaLabel?: string }) {
  return (
    <DeskGlyph><span
      className={`material-symbols-rounded ${className}`}
      style={{ fontSize: size, color, lineHeight: 1 }}
      aria-hidden={ariaLabel ? undefined : true}
      aria-label={ariaLabel}
      role={ariaLabel ? "img" : undefined}
    >
      {name}
    </span></DeskGlyph>
  );
}
