"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { useT } from "@/lib/i18n";
import { taskTitle } from "@/lib/task-title";
import { renderText } from "@/lib/chat-markdown";
import { mediaUrl } from "@/lib/chat-media";
import { CHAT_ATTACHMENT_MAX_BYTES, createPreviewUrl, revokePreviews } from "@/lib/chat-attachments";
import {
  continueList,
  imageToken,
  indentLines,
  insertBlock,
  insertText,
  planChecks,
  planScore,
  PLAN_SECTIONS,
  renumberImageTokens,
  toggleLineStyle,
  wrapSelection,
  type EditResult,
  type LineStyle,
  type PlanChecks,
  type PlanSection,
} from "@/lib/plan-editor";
import {
  buildNewAppPrompt,
  buildResumeProjectPrompt,
  buildTeamProjectPrompt,
  DEFAULT_NEW_APP_TEMPLATE,
  NEW_APP_TEMPLATES,
  dispatchChatMessage,
  dispatchOpenApp,
  type NewAppTemplate,
} from "@/lib/ui-events";
import { CLAWDLE_APP_ID, safeCanvasId } from "@/lib/clawdle/model";
import { CLAWDLE_API } from "@/lib/clawdle/use-clawdle-canvas";
import { fetchCanvasPng } from "@/lib/clawdle/use-clawdle-chat-cards";
import { Bar, Button, Field, Icon, Row, Section, Segments, Select, Switch } from "./kit";
import "./coding/planner.css";

/**
 * The Create PLANNER — what "Create app" opens, wherever it is pressed: the
 * chat composer's `+`, the desktop's `+` tile, the Coding Agent's buttons, the
 * assistant's `ui_open_card`.
 *
 * Redesigned on 2026-11-01 at the owner's ask ("make it like a planner, an
 * advanced text editor … bullets, paste images rendered as small thumbs …
 * for easy create / edit of complex tasks"). It used to be a five-field card
 * over the chat composer; it is now a window of its own (PopoutWindow, drawn
 * by CodingChatCards' NewAppCardSlot) holding:
 *
 * - ONE brief, written in Markdown in an editor with a toolbar — heading,
 *   bold, italic, bulleted / numbered / check lists, quote, code — lists that
 *   continue on Enter and end on an empty item, Tab / Shift+Tab to indent,
 *   Ctrl+B / Ctrl+I, and a Preview drawn by the chat's own renderer;
 * - planning SECTIONS the toolbar inserts (Goal, Features, Screens and
 *   layout, Data, Done when, Constraints) and a PLAN CHECK beside the brief
 *   that says what a strong brief still lacks — a nudge, never a gate;
 * - PICTURES: pasted, dropped or picked, staged on the box through the chat's
 *   own staging route, drawn as small thumbnails and referred to in the brief
 *   as `[image 1]`; the composed message names their paths and tells the
 *   assistant how a run gets them (`referencesLines` in ui-events);
 * - the switches — Run as a coding team, Ultracode, and Show me the plan
 *   first — and the starter for a new app;
 * - a DRAFT kept in this browser as the owner types, so a long plan survives
 *   a closed window, a refresh or a stray Escape; Create clears it.
 *
 * It still composes ONE message and hands it to the mascot chat through
 * `dispatchChatMessage`: the run is the assistant's to start, with the tools
 * it has, and the owner watches it happen in the chat. Two modes, as before:
 * a NEW app, or an EXISTING project with what its next run should do.
 */

/** Where the planner remembers the owner's last choice of each switch (per browser). */
const TOGGLE_STORAGE = {
  team: "clawbox:create-card:team",
  ultracode: "clawbox:create-card:ultracode",
  planFirst: "clawbox:create-card:plan-first",
} as const;
type ToggleName = keyof typeof TOGGLE_STORAGE;

/** The remembered choice, or off: a private window, blocked storage or a throwing accessor all read as off. */
function rememberedToggle(which: ToggleName): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage?.getItem(TOGGLE_STORAGE[which]) === "1";
  } catch {
    return false;
  }
}

function rememberToggle(which: ToggleName, on: boolean): void {
  try {
    window.localStorage?.setItem(TOGGLE_STORAGE[which], on ? "1" : "0");
  } catch {
    // localStorage unavailable: the choice holds for this window and no longer.
  }
}

/** Where the draft lives (per browser). Versioned: a later shape reads an older one as nothing. */
export const PLANNER_DRAFT_KEY = "clawbox:create-planner:draft:v1";

interface PlannerImage {
  /** Local key for the strip; never sent. */
  key: string;
  name: string;
  /** The staged copy's absolute path — empty while it is uploading. */
  path: string;
  /** A local object URL, while this page holds the bytes. */
  previewUrl?: string;
  uploading?: boolean;
}

interface PlannerDraft {
  mode: WizardMode;
  name: string;
  brief: string;
  template: NewAppTemplate;
  stack: string;
  projectDir: string;
  images: { name: string; path: string }[];
}

function readDraft(): PlannerDraft | null {
  try {
    const raw = typeof window === "undefined" ? null : window.localStorage?.getItem(PLANNER_DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<PlannerDraft> | null;
    if (!d || typeof d !== "object") return null;
    return {
      mode: d.mode === "existing" ? "existing" : "new",
      name: typeof d.name === "string" ? d.name : "",
      brief: typeof d.brief === "string" ? d.brief : "",
      template: NEW_APP_TEMPLATES.includes(d.template as NewAppTemplate) ? (d.template as NewAppTemplate) : DEFAULT_NEW_APP_TEMPLATE,
      stack: typeof d.stack === "string" ? d.stack : "",
      projectDir: typeof d.projectDir === "string" ? d.projectDir : "",
      images: Array.isArray(d.images)
        ? d.images.filter((i): i is { name: string; path: string } => !!i && typeof i.name === "string" && typeof i.path === "string" && !!i.path)
        : [],
    };
  } catch {
    return null;
  }
}

function writeDraft(draft: PlannerDraft | null): void {
  try {
    if (!draft) window.localStorage?.removeItem(PLANNER_DRAFT_KEY);
    else window.localStorage?.setItem(PLANNER_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // No storage: the plan lives as long as the window does.
  }
}

/** Nothing worth keeping: no name, no brief, no stack, no pictures. */
function draftIsEmpty(d: Pick<PlannerDraft, "name" | "brief" | "stack" | "images">): boolean {
  return !d.name.trim() && !d.brief.trim() && !d.stack.trim() && d.images.length === 0;
}

/**
 * The longest name the planner accepts — the same bound as
 * assertProjectName in src/lib/code-projects.ts (MAX_PROJECT_NAME_LENGTH),
 * which is what refuses the name once the assistant scaffolds the project.
 * Checked here so the owner hears it before the handoff, not from a tool
 * error in the chat. Exported so a test can pin the two together; a client
 * component cannot import the library constant, which pulls in fs.
 */
export const NEW_APP_NAME_MAX = 60;

/**
 * The brief ceiling when the caller has no live status to read it from — the
 * run route's own default for `maxTaskChars`. The route refuses anything
 * longer anyway; this only lets the planner say so first.
 */
export const DEFAULT_MAX_TASK_CHARS = 4_000;

/** Pictures one plan may carry. */
export const PLANNER_MAX_IMAGES = 12;

/** The select's option label per starter — the order and default live in ui-events. */
const NEW_APP_TEMPLATE_LABEL: Record<NewAppTemplate, string> = {
  nextjs: "codingAgent.newTemplateNextjs",
  react: "codingAgent.newTemplateReact",
  app: "codingAgent.newTemplateApp",
  blank: "codingAgent.newTemplateBlank",
};

/** Each section's heading key; the heading is inserted in the owner's language. */
const SECTION_KEY: Record<PlanSection, string> = {
  goal: "codingAgent.planner.sectionGoal",
  features: "codingAgent.planner.sectionFeatures",
  screens: "codingAgent.planner.sectionScreens",
  data: "codingAgent.planner.sectionData",
  done: "codingAgent.planner.sectionDone",
  constraints: "codingAgent.planner.sectionConstraints",
};

/** What a section starts with under its heading: a list for the list-shaped ones, a checklist for "done when". */
const SECTION_START: Record<PlanSection, string> = {
  goal: "",
  features: "- ",
  screens: "- ",
  data: "- ",
  done: "- [ ] ",
  constraints: "- ",
};

/** English words a "done when" heading may start with, beside the owner's own language. */
const DONE_HEADINGS_EN = ["done when", "acceptance", "definition of done", "success"];

/** A native select clips its option at the edge with nothing to say so; an ellipsis at least reads as a cut. */
const SELECT = "k-select overflow-hidden text-ellipsis whitespace-nowrap";

/**
 * The first line of the last run's task, for the "Last run:" note.
 *
 * Cut with an ellipsis rather than in silence: the hard 120-character slice
 * ended "…and quote the", which reads as a rendering fault rather than as a
 * summary. Exported for its test.
 */
export function lastRunSummary(task: string, max = 120): string {
  const line = taskTitle(task, Number.MAX_SAFE_INTEGER);
  return line.length > max ? `${line.slice(0, max).trimEnd()}…` : line;
}

/**
 * What the "Last run:" line says about a run.
 *
 * An automatic review pass has no task of its own — its `task` IS the
 * REVIEW_PASS_TASK prompt the runner hands the model — so its first line read
 * "Automatic review pass. Start by running the project's own verification —
 * its tests or build — in THIS pass and quote the" here while the sidebar,
 * the run's page and the breadcrumb all called it "Automatic review pass of
 * run-xyz". Same rule as theirs, from the same key.
 */
export function lastRunLabel(
  run: { task: string; reviewOf?: string | null },
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  return run.reviewOf ? t("codingAgent.reviewPassTitle", { id: run.reviewOf }) : lastRunSummary(run.task);
}

/** One row of GET /setup-api/coding-agent/projects, as the planner reads it. */
interface ProjectRow {
  folder: string;
  directory: string;
  kind: "folder" | "codeProject";
  name: string;
  latestRun: { id: string; status: string; task: string; reviewOf?: string | null } | null;
}

function isProjectRow(value: unknown): value is ProjectRow {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.folder === "string" && typeof r.directory === "string" && typeof r.name === "string"
    && (r.kind === "folder" || r.kind === "codeProject");
}

/** The route answers a bare array or `{ projects }`; both read the same. */
function projectRowsOf(data: unknown): ProjectRow[] {
  const list = Array.isArray(data) ? data : (data as { projects?: unknown } | null)?.projects;
  return Array.isArray(list) ? list.filter(isProjectRow) : [];
}

type WizardMode = "new" | "existing";

/**
 * The names the pictures are staged under. A clipboard picture arrives as the
 * generic "image.png"; it is stamped so a burst of pastes in one millisecond
 * cannot collide on disk (the chat composer's rule).
 */
export function stagedNames(files: File[]): string[] {
  const stamp = Date.now();
  return files.map((file, idx) => {
    const generic = !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name);
    return generic ? `plan-${stamp}-${idx}.${file.type.split("/")[1] || "png"}` : file.name;
  });
}

let imageKeySeq = 0;
const nextImageKey = () => `img-${Date.now().toString(36)}-${(imageKeySeq += 1)}`;

/**
 * Apply an edit to the textarea so the browser's own UNDO still works: the
 * changed span is selected and replaced through `insertText`, which records
 * one undo step, and fires the input event React reads. Where the command is
 * missing (jsdom, an old engine) the value is set directly. The caret then
 * goes where the edit says.
 */
function applyToTextarea(el: HTMLTextAreaElement | null, current: string, edit: EditResult, setValue: (v: string) => void): void {
  let done = false;
  if (el && typeof document !== "undefined" && typeof document.execCommand === "function") {
    let p = 0;
    const max = Math.min(current.length, edit.value.length);
    while (p < max && current[p] === edit.value[p]) p += 1;
    let s = 0;
    while (s < max - p && current[current.length - 1 - s] === edit.value[edit.value.length - 1 - s]) s += 1;
    const replacement = edit.value.slice(p, edit.value.length - s);
    try {
      el.focus();
      // A hidden editor (Preview showing) cannot take focus, and the command
      // types into whatever HAS it — never anything but the editor.
      if (document.activeElement !== el) throw new Error("editor not focused");
      el.setSelectionRange(p, current.length - s);
      done = replacement ? document.execCommand("insertText", false, replacement) : document.execCommand("delete", false);
      // The command ran but the text is not what it should be: put it right.
      if (done && el.value !== edit.value) done = false;
    } catch {
      done = false;
    }
  }
  if (!done) setValue(edit.value);
  if (el) {
    const place = () => {
      try { el.setSelectionRange(edit.selectionStart, edit.selectionEnd); } catch { /* detached */ }
    };
    if (done) place();
    else requestAnimationFrame(place);
  }
}

/** The editor keeps its selection: a mousedown on a button would take the focus first. */
const keepSelection = (e: ReactMouseEvent) => e.preventDefault();

/** One toolbar button: an icon, a name for the screen reader and the tooltip. */
function ToolButton({ icon, label, onClick, testId, active = false }: { icon: string; label: string; onClick: () => void; testId: string; active?: boolean }) {
  return <Button kind="quiet" small only icon={icon} onMouseDown={keepSelection} onClick={onClick} title={label} aria-label={label} aria-pressed={active || undefined} testId={testId} />;
}

export interface NewAppWizardCardProps {
  /** The run route's `maxTaskChars`, when the caller has read it. */
  maxTaskChars?: number;
  /** Cancel, and Create once the message is in the chat. */
  onClose: () => void;
  /** After Create only: the message has been handed to the chat. */
  onHanded?: () => void;
  /** Open in the existing-project mode with this directory picked. */
  initialProject?: string;
  /** Open with the team switch on: the message asks for coding_team_run. */
  initialTeam?: boolean;
  /** A Clawdle canvas to attach as the next picture; a new `seq` attaches it again. */
  attachCanvas?: { id: string; seq: number };
}

interface CanvasRow {
  id: string;
  title: string;
}

/** The Clawdle list route's canvases, ids rebuilt; [] for anything else. */
function canvasRowsOf(body: unknown): CanvasRow[] {
  const list = (body as { canvases?: unknown } | null)?.canvases;
  if (!Array.isArray(list)) return [];
  return list.flatMap((c: { id?: unknown; title?: unknown }) => {
    const id = safeCanvasId(c?.id);
    return id ? [{ id, title: typeof c.title === "string" ? c.title : "" }] : [];
  });
}

/** A blank Clawdle canvas (POST /setup-api/clawdle), or a throw. */
async function createCanvas(): Promise<CanvasRow> {
  const res = await fetch(CLAWDLE_API, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const body = (await res.json().catch(() => null)) as { doc?: { id?: unknown; title?: unknown } } | null;
  const id = res.ok ? safeCanvasId(body?.doc?.id) : null;
  if (!id) throw new Error(`HTTP ${res.status}`);
  return { id, title: typeof body?.doc?.title === "string" ? body.doc.title : "" };
}

export default function NewAppWizardCard({
  maxTaskChars = DEFAULT_MAX_TASK_CHARS,
  onClose,
  onHanded,
  initialProject,
  initialTeam,
  attachCanvas,
}: NewAppWizardCardProps) {
  const { t } = useT();
  const ids = useId();
  // The draft, read once: what the owner left here last time. An opener that
  // names a project wins over the draft's mode and project, never over its text.
  const [draft] = useState(readDraft);
  const [mode, setMode] = useState<WizardMode>(initialProject ? "existing" : draft?.mode ?? "new");
  const [name, setName] = useState(draft?.name ?? "");
  const [brief, setBrief] = useState(draft?.brief ?? "");
  const [template, setTemplate] = useState<NewAppTemplate>(draft?.template ?? DEFAULT_NEW_APP_TEMPLATE);
  const [stack, setStack] = useState(draft?.stack ?? "");
  const [projectDir, setProjectDir] = useState(initialProject ?? draft?.projectDir ?? "");
  const [images, setImages] = useState<PlannerImage[]>(() => (draft?.images ?? []).map((i) => ({ key: nextImageKey(), name: i.name, path: i.path })));
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"write" | "preview">("write");
  const [sectionsOpen, setSectionsOpen] = useState(false);
  const [clearArmed, setClearArmed] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  // The switches: a team, ultracode, and "show me the plan first". A host that
  // opens the planner FOR a team wins over the remembered choice.
  const [team, setTeam] = useState(() => initialTeam === true || rememberedToggle("team"));
  const [ultracode, setUltracode] = useState(() => rememberedToggle("ultracode"));
  const [planFirst, setPlanFirst] = useState(() => rememberedToggle("planFirst"));
  const toggleTeam = (on: boolean) => { setTeam(on); rememberToggle("team", on); };
  const toggleUltracode = (on: boolean) => { setUltracode(on); rememberToggle("ultracode", on); };
  const togglePlanFirst = (on: boolean) => { setPlanFirst(on); rememberToggle("planFirst", on); };

  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  // The owner's projects, read the first time the existing-project mode is
  // opened: null until then, [] when the box has none (or could not say).
  const [projects, setProjects] = useState<ProjectRow[] | null>(null);
  useEffect(() => {
    if (mode !== "existing" || projects !== null) return;
    let active = true;
    fetch("/setup-api/coding-agent/projects", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => { if (active) setProjects(projectRowsOf(data)); })
      .catch(() => { if (active) setProjects([]); });
    return () => { active = false; };
  }, [mode, projects]);
  const project = projects?.find((p) => p.directory === projectDir) ?? null;

  // First focus: the name for a new app with none yet, otherwise the brief.
  useLayoutEffect(() => {
    if (mode === "new" && !name) nameRef.current?.focus();
    else editorRef.current?.focus();
    // Once, on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The draft, kept as the owner types (debounced), and dropped when there is
  // nothing in it. Uploads in flight are not saved — they have no path yet —
  // and neither are their `[image N]` tokens: a draft restored with a token
  // and no picture would name something the run never gets. The later
  // pictures' numbers move down to match what IS saved.
  const stableImages = images.filter((i) => i.path && !i.uploading).map((i) => ({ name: i.name, path: i.path }));
  let savedBrief = brief;
  for (let i = images.length - 1; i >= 0; i -= 1) {
    if (images[i].uploading || !images[i].path) savedBrief = renumberImageTokens(savedBrief, i + 1);
  }
  const draftJson = JSON.stringify({ mode, name, brief: savedBrief, template, stack, projectDir, images: stableImages });
  // The draft as storage holds it now — what the planner opened with, then
  // every write. A close writes only when what is on screen differs from it.
  const writtenRef = useRef<string>(draftJson);
  const handedRef = useRef(false);
  const latestDraftRef = useRef(draftJson);
  useEffect(() => { latestDraftRef.current = draftJson; }, [draftJson]);
  const persist = useCallback((json: string): boolean => {
    if (handedRef.current || json === writtenRef.current) return false;
    const d = JSON.parse(json) as PlannerDraft;
    const empty = draftIsEmpty(d);
    writeDraft(empty ? null : d);
    writtenRef.current = json;
    return !empty;
  }, []);
  useEffect(() => {
    if (draftJson === writtenRef.current) return;
    const timer = setTimeout(() => {
      setSavedAt(persist(draftJson) ? Date.now() : null);
    }, 400);
    return () => clearTimeout(timer);
  }, [draftJson, persist]);
  // Closed inside the debounce (Escape, Cancel, the window's X) or the page
  // going away (a refresh does not promise React's cleanup): the last
  // keystrokes are written on the way out — unless Create handed the plan
  // over, the one close that clears the draft.
  useEffect(() => {
    const flush = () => { persist(latestDraftRef.current); };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [persist]);

  // Object URLs pin their Blob until revoked: released when the window goes.
  const imagesRef = useRef(images);
  useEffect(() => { imagesRef.current = images; }, [images]);
  useEffect(() => () => revokePreviews(imagesRef.current), []);
  // Uploads that land after the window closed must not touch its state.
  const aliveRef = useRef(true);
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);

  const edit = useCallback((fn: (value: string, s: number, e: number) => EditResult | null) => {
    const el = editorRef.current;
    const value = el?.value ?? brief;
    const s = el?.selectionStart ?? value.length;
    const e = el?.selectionEnd ?? value.length;
    const result = fn(value, s, e);
    if (!result) return false;
    applyToTextarea(el, value, result, (v) => { setBrief(v); setError(null); });
    return true;
  }, [brief]);

  const lineStyle = (style: LineStyle) => { setView("write"); edit((v, s, e) => toggleLineStyle(v, s, e, style)); };
  const wrap = (before: string, after: string, placeholderKey: string) => {
    setView("write");
    edit((v, s, e) => wrapSelection(v, s, e, before, after, t(placeholderKey)));
  };
  const addSection = (section: PlanSection) => {
    setSectionsOpen(false);
    setView("write");
    edit((v, s, e) => insertBlock(v, s, e, `## ${t(SECTION_KEY[section])}\n${SECTION_START[section]}`));
  };

  // ── Pictures ──
  /** Answers whether any of `files` went into the strip. */
  const addImages = (files: File[]): boolean => {
    let pictures = files.filter((f) => typeof f.type === "string" && f.type.startsWith("image/"));
    if (pictures.length === 0) {
      if (files.length > 0) setError(t("codingAgent.planner.imageOnly"));
      return false;
    }
    // Too big for the staging route: refused here, before a thumbnail or a
    // token is made for a picture that could never arrive.
    const tooBig = pictures.filter((f) => f.size > CHAT_ATTACHMENT_MAX_BYTES);
    if (tooBig.length > 0) {
      setError(t("codingAgent.planner.imageFailed", { name: tooBig[0].name || "image" }));
      pictures = pictures.filter((f) => f.size <= CHAT_ATTACHMENT_MAX_BYTES);
      if (pictures.length === 0) return false;
    }
    const room = PLANNER_MAX_IMAGES - images.length;
    if (room <= 0) { setError(t("codingAgent.planner.imageTooMany", { max: PLANNER_MAX_IMAGES })); return false; }
    const taken = pictures.slice(0, room);
    if (pictures.length > room) setError(t("codingAgent.planner.imageTooMany", { max: PLANNER_MAX_IMAGES }));
    else if (tooBig.length === 0) setError(null);
    const entries: PlannerImage[] = stagedNames(taken).map((name, idx) => (
      { key: nextImageKey(), name, path: "", previewUrl: createPreviewUrl(taken[idx]), uploading: true }
    ));
    // The pictures' tokens go in at the caret now, numbered after the ones
    // already in the strip, so the brief says where each belongs.
    const first = images.length + 1;
    const tokens = entries.map((_, i) => imageToken(first + i)).join(" ");
    setView("write");
    edit((v, s, e) => insertText(v, s, e, (s > 0 && !/\s$/.test(v.slice(0, s)) ? " " : "") + tokens + " "));
    setImages((prev) => [...prev, ...entries]);
    taken.forEach((file, idx) => { void upload(file, entries[idx]); });
    return true;
  };

  const removeImage = (key: string) => {
    const index = images.findIndex((i) => i.key === key);
    if (index === -1) return;
    revokePreviews([images[index]]);
    setImages((prev) => prev.filter((i) => i.key !== key));
    setBrief((b) => renumberImageTokens(b, index + 1));
  };

  const upload = async (file: File, entry: PlannerImage) => {
    const fail = () => {
      if (!aliveRef.current) { revokePreviews([entry]); return; }
      setError(t("codingAgent.planner.imageFailed", { name: entry.name }));
      // Taken out of the strip and the brief together, by its place NOW.
      const index = imagesRef.current.findIndex((i) => i.key === entry.key);
      if (index !== -1) {
        setImages((prev) => prev.filter((i) => i.key !== entry.key));
        setBrief((b) => renumberImageTokens(b, index + 1));
      }
      revokePreviews([entry]);
    };
    try {
      const form = new FormData();
      form.append("file", file, entry.name);
      const res = await fetch("/setup-api/chat/attachments", { method: "POST", body: form });
      const json = (await res.json().catch(() => ({}))) as { name?: unknown; path?: unknown };
      const path = typeof json.path === "string" ? json.path.trim() : "";
      if (!res.ok || !path) { fail(); return; }
      if (!aliveRef.current) { revokePreviews([entry]); return; }
      const name = typeof json.name === "string" && json.name.trim() ? json.name : entry.name;
      setImages((prev) => prev.map((i) => (i.key === entry.key ? { ...i, name, path, uploading: false } : i)));
    } catch {
      fail();
    }
  };

  // ── Clawdle (TASK-2881): a shared canvas as a picture of the plan ──
  // Its PNG (the server's snapshot, what the agent sees) goes through
  // addImages like any picture: the same limits, the same [image N] at the
  // caret, the same renumbering. The bar also makes a blank canvas to sketch
  // on and generates a picture into one, opening it in Clawdle; the sketch
  // is then offered for attaching when the owner comes back here.
  const [clawdleOpen, setClawdleOpen] = useState(false);
  const [canvases, setCanvases] = useState<CanvasRow[] | null>(null);
  const [canvasPick, setCanvasPick] = useState("current");
  const [sketch, setSketch] = useState<CanvasRow | null>(null);
  const [genPrompt, setGenPrompt] = useState("");
  const [clawdleBusy, setClawdleBusy] = useState<null | "attach" | "new" | "generate">(null);
  /** Canvas pictures still on their way (two Use as app idea hand-offs can overlap); Create waits for all of them. */
  const [snapshotsPending, setSnapshotsPending] = useState(0);
  // The latest addImages, for a picture that arrives after an await.
  const addImagesRef = useRef(addImages);
  useEffect(() => { addImagesRef.current = addImages; });
  useEffect(() => {
    if (!clawdleOpen) return;
    let live = true;
    fetch(CLAWDLE_API, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => { if (live) setCanvases(canvasRowsOf(body)); })
      .catch(() => { if (live) setCanvases([]); });
    return () => { live = false; };
  }, [clawdleOpen]);

  const attachCanvasPng = useCallback(async (id: string, title: string | null): Promise<boolean> => {
    if (imagesRef.current.length >= PLANNER_MAX_IMAGES) {
      setError(t("codingAgent.planner.imageTooMany", { max: PLANNER_MAX_IMAGES }));
      return false;
    }
    setClawdleBusy("attach");
    setSnapshotsPending((n) => n + 1);
    try {
      const file = await fetchCanvasPng(id, title);
      if (!aliveRef.current) return false;
      // False when the strip filled up meanwhile, or the picture is too big: the offer stays.
      return addImagesRef.current([file]);
    } catch {
      if (aliveRef.current) setError(t("codingAgent.planner.clawdleFailed"));
      return false;
    } finally {
      if (aliveRef.current) {
        setClawdleBusy(null);
        setSnapshotsPending((n) => n - 1);
      }
    }
  }, [t]);

  // Clawdle's Use as app idea: the canvas it handed over, once per hand-off.
  const attachedSeq = useRef(0);
  useEffect(() => {
    if (!attachCanvas || attachCanvas.seq === attachedSeq.current) return;
    attachedSeq.current = attachCanvas.seq;
    void attachCanvasPng(attachCanvas.id, null);
  }, [attachCanvas, attachCanvasPng]);

  const attachPicked = () => {
    if (clawdleBusy) return;
    const title = canvases?.find((c) => c.id === canvasPick)?.title ?? null;
    void attachCanvasPng(canvasPick, title);
  };

  const attachSketch = async () => {
    if (!sketch || clawdleBusy) return;
    if (await attachCanvasPng(sketch.id, sketch.title)) setSketch(null);
  };

  const openSketch = async () => {
    if (clawdleBusy) return;
    setClawdleBusy("new");
    setError(null);
    try {
      const canvas = await createCanvas();
      if (!aliveRef.current) return;
      setSketch(canvas);
      dispatchOpenApp(CLAWDLE_APP_ID, { meta: { canvasId: canvas.id } });
    } catch {
      if (aliveRef.current) setError(t("clawdle.createFailed"));
    } finally {
      if (aliveRef.current) setClawdleBusy(null);
    }
  };

  const generateIntoCanvas = async () => {
    const prompt = genPrompt.trim();
    if (!prompt || clawdleBusy) return;
    setClawdleBusy("generate");
    setError(null);
    // Into the sketch this planner opened, else a fresh canvas — which goes
    // again with a refusal, so a box that cannot draw collects no blanks.
    let made: CanvasRow | null = null;
    const discard = () => {
      const id = made?.id;
      if (id) void Promise.resolve().then(() => fetch(`${CLAWDLE_API}/${encodeURIComponent(id)}`, { method: "DELETE" })).catch(() => {});
    };
    let target: CanvasRow | null = sketch;
    try {
      if (!target) {
        made = await createCanvas();
        target = made;
      }
      const res = await fetch(`${CLAWDLE_API}/${encodeURIComponent(target.id)}/generate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt }),
      });
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      if (!res.ok) {
        discard();
        // The box's own sentence: not linked, allowance spent, busy …
        if (aliveRef.current) setError(typeof body?.error === "string" && body.error.trim() ? body.error : t("codingAgent.planner.clawdleGenerateFailed"));
        return;
      }
      if (!aliveRef.current) return;
      setSketch(target);
      setGenPrompt("");
      dispatchOpenApp(CLAWDLE_APP_ID, { meta: { canvasId: target.id } });
    } catch {
      discard();
      if (aliveRef.current) setError(t(target ? "codingAgent.planner.clawdleGenerateFailed" : "clawdle.createFailed"));
    } finally {
      if (aliveRef.current) setClawdleBusy(null);
    }
  };

  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith("image/"));
    if (files.length === 0) return;
    e.preventDefault();
    addImages(files);
  };

  const onDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    const files = Array.from(e.dataTransfer?.files ?? []);
    setDragOver(false);
    if (files.length === 0) return;
    e.preventDefault();
    addImages(files);
  };

  // ── Keys ──
  const onEditorKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key === "Enter") { e.preventDefault(); create(); return; }
    if (mod && !e.shiftKey && !e.altKey && (e.key === "b" || e.key === "B")) { e.preventDefault(); wrap("**", "**", "codingAgent.planner.placeholderBold"); return; }
    if (mod && !e.shiftKey && !e.altKey && (e.key === "i" || e.key === "I")) { e.preventDefault(); wrap("_", "_", "codingAgent.planner.placeholderItalic"); return; }
    if (e.key === "Enter" && !e.shiftKey && !mod && !e.altKey) {
      if (edit((v, s, end) => continueList(v, s, end))) e.preventDefault();
      return;
    }
    if (e.key === "Tab" && !mod && !e.altKey) {
      if (edit((v, s, end) => indentLines(v, s, end, e.shiftKey))) e.preventDefault();
    }
  };

  // ── The plan check ──
  const checks: PlanChecks = planChecks(brief, images.length, [t(SECTION_KEY.done), ...DONE_HEADINGS_EN]);
  const score = planScore(checks);
  const CHECK_ROWS: { id: keyof PlanChecks; label: string; section: PlanSection | null }[] = [
    { id: "goal", label: t("codingAgent.planner.checkGoal"), section: "goal" },
    { id: "features", label: t("codingAgent.planner.checkFeatures"), section: "features" },
    { id: "done", label: t("codingAgent.planner.checkDone"), section: "done" },
    { id: "references", label: t("codingAgent.planner.checkReferences"), section: null },
  ];

  // ── Create ──
  const references = images.filter((i) => i.path && !i.uploading).map((i) => i.path);
  // A canvas's picture still being drawn counts too: it is not in the strip until it arrives.
  const uploading = images.some((i) => i.uploading) || snapshotsPending > 0;
  const create = () => {
    if (uploading) return setError(t("codingAgent.planner.imageUploading"));
    const trimmedBrief = brief.trim();
    if (trimmedBrief.length > maxTaskChars) return setError(t("codingAgent.newWhatTooLong", { max: maxTaskChars }));
    const opts = { team, ultracode, planFirst, references };
    if (mode === "existing") {
      if (!project) return setError(t("codingAgent.newProjectRequired"));
      if (!trimmedBrief) return setError(t("codingAgent.newWhatRequired"));
      const req = {
        name: project.name,
        directory: project.directory,
        kind: project.kind,
        folder: project.folder,
        instructions: trimmedBrief,
        latestRun: project.latestRun,
      };
      dispatchChatMessage(team ? buildTeamProjectPrompt(req, opts) : buildResumeProjectPrompt(req, opts));
    } else {
      const trimmedName = name.trim();
      if (!trimmedName) { nameRef.current?.focus(); return setError(t("codingAgent.newNameRequired")); }
      if (trimmedName.length > NEW_APP_NAME_MAX) return setError(t("codingAgent.newNameTooLong", { max: NEW_APP_NAME_MAX }));
      if (!trimmedBrief) return setError(t("codingAgent.newWhatRequired"));
      dispatchChatMessage(buildNewAppPrompt({ name: trimmedName, description: trimmedBrief, template, stack }, opts));
    }
    setError(null);
    // Handed over: the draft has done its job.
    handedRef.current = true;
    writeDraft(null);
    onClose();
    onHanded?.();
  };

  const clearAll = () => {
    if (!clearArmed) { setClearArmed(true); return; }
    setClearArmed(false);
    revokePreviews(images);
    setImages([]);
    setBrief("");
    setName("");
    setStack("");
    setError(null);
    writeDraft(null);
    // Storage holds no draft now: the same text typed again must be written.
    writtenRef.current = "";
    setSavedAt(null);
    editorRef.current?.focus();
  };
  // The sections menu closes on a press anywhere outside it.
  const sectionsRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!sectionsOpen) return;
    const onDown = (e: PointerEvent) => {
      if (sectionsRef.current && e.target instanceof Node && sectionsRef.current.contains(e.target)) return;
      setSectionsOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [sectionsOpen]);

  // An armed Clear disarms itself.
  useEffect(() => {
    if (!clearArmed) return;
    const timer = setTimeout(() => setClearArmed(false), 3_000);
    return () => clearTimeout(timer);
  }, [clearArmed]);

  const count = brief.trim().length;
  const over = count > maxTaskChars;

  return (
    <form onSubmit={(e) => { e.preventDefault(); create(); }} className="k pl" data-testid="coding-agent-new-card">
      {/* ── Head: the mode, then the name or the project ── */}
      <div className="pl-head">
        <div className="pl-title">
          <div>
            <p className="pl-kicker">{t("codingAgent.planner.kicker")}</p>
            <p className="k-sec-title">{t(mode === "existing" ? "codingAgent.newModeExisting" : "codingAgent.newTitle")}</p>
          </div>
          <Segments
            label={t("codingAgent.newTitle")}
            value={mode}
            onPick={(m) => { setMode(m); setError(null); }}
            options={[
              { id: "new", label: t("codingAgent.newModeNew"), testId: "coding-agent-new-mode-new" },
              { id: "existing", label: t("codingAgent.newModeExisting"), testId: "coding-agent-new-mode-existing" },
            ]}
          />
        </div>
        {mode === "existing" ? (
          <div className="k-field">
            <label htmlFor={`${ids}-project`} className="k-field-label">{t("codingAgent.newProjectLabel")}</label>
            <select
              id={`${ids}-project`}
              value={projectDir}
              onChange={(e) => { setProjectDir(e.target.value); setError(null); }}
              disabled={projects === null || projects.length === 0}
              data-testid="coding-agent-new-project"
              className={SELECT}
            >
              <option value="">
                {projects === null ? t("codingAgent.newProjectsLoading") : projects.length === 0 ? t("codingAgent.newNoProjects") : "—"}
              </option>
              {(projects ?? []).map((p) => (
                <option key={p.directory} value={p.directory}>
                  {p.name} · {t(p.kind === "codeProject" ? "codingAgent.newKindCodeProject" : "codingAgent.newKindFolder")}
                </option>
              ))}
            </select>
            {project?.latestRun && (
              <span className="k-help" data-testid="coding-agent-new-last-run">
                {t("codingAgent.newLastRun", { task: lastRunLabel(project.latestRun, t) })}
              </span>
            )}
          </div>
        ) : (
          <Field
            ref={nameRef}
            type="text"
            label={t("codingAgent.newNameLabel")}
            value={name}
            onChange={(e) => { setName(e.target.value); setError(null); }}
            onKeyDown={(e) => {
              // Enter in the name moves on to the brief rather than sending a plan with no body.
              if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); editorRef.current?.focus(); }
            }}
            maxLength={NEW_APP_NAME_MAX}
            placeholder={t("codingAgent.newNamePlaceholder")}
            testId="coding-agent-new-name"
          />
        )}
      </div>

      {/* ── Body: the editor, and the plan's side panel ── */}
      <div className="pl-body">
        <div
          className="pl-editor"
          data-drop={dragOver ? "" : undefined}
          onDragOver={(e) => { if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) { e.preventDefault(); setDragOver(true); } }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
          data-testid="coding-agent-planner-editor"
        >
          <div className="pl-tools" role="toolbar" aria-label={t("codingAgent.planner.toolbar")}>
            <ToolButton icon="title" label={t("codingAgent.planner.toolHeading")} onClick={() => lineStyle("heading")} testId="coding-agent-planner-tool-heading" />
            <ToolButton icon="format_bold" label={t("codingAgent.planner.toolBold")} onClick={() => wrap("**", "**", "codingAgent.planner.placeholderBold")} testId="coding-agent-planner-tool-bold" />
            <ToolButton icon="format_italic" label={t("codingAgent.planner.toolItalic")} onClick={() => wrap("_", "_", "codingAgent.planner.placeholderItalic")} testId="coding-agent-planner-tool-italic" />
            <i aria-hidden="true" />
            <ToolButton icon="format_list_bulleted" label={t("codingAgent.planner.toolBullet")} onClick={() => lineStyle("bullet")} testId="coding-agent-planner-tool-bullet" />
            <ToolButton icon="format_list_numbered" label={t("codingAgent.planner.toolNumber")} onClick={() => lineStyle("number")} testId="coding-agent-planner-tool-number" />
            <ToolButton icon="checklist" label={t("codingAgent.planner.toolCheck")} onClick={() => lineStyle("check")} testId="coding-agent-planner-tool-check" />
            <ToolButton icon="format_quote" label={t("codingAgent.planner.toolQuote")} onClick={() => lineStyle("quote")} testId="coding-agent-planner-tool-quote" />
            <ToolButton icon="code" label={t("codingAgent.planner.toolCode")} onClick={() => wrap("`", "`", "codingAgent.planner.placeholderCode")} testId="coding-agent-planner-tool-code" />
            <i aria-hidden="true" />
            <ToolButton icon="add_photo_alternate" label={t("codingAgent.planner.toolImage")} onClick={() => fileInputRef.current?.click()} testId="coding-agent-planner-tool-image" />
            <ToolButton icon="draw" label={t("codingAgent.planner.toolClawdle")} onClick={() => setClawdleOpen((o) => !o)} testId="coding-agent-planner-tool-clawdle" active={clawdleOpen} />
            <div className="pl-sections" ref={sectionsRef}>
              <Button kind="quiet" small icon="playlist_add" onMouseDown={keepSelection} onClick={() => setSectionsOpen((o) => !o)} aria-expanded={sectionsOpen} aria-haspopup="menu" testId="coding-agent-planner-sections">
                {t("codingAgent.planner.toolSection")}
              </Button>
              {sectionsOpen && (
                <div
                  role="menu"
                  className="k-pop"
                  // Handled here: `preventDefault` tells the window not to close on the same key.
                  onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setSectionsOpen(false); } }}
                  data-testid="coding-agent-planner-sections-menu"
                >
                  {PLAN_SECTIONS.map((s) => (
                    <button key={s} type="button" role="menuitem" onMouseDown={keepSelection} onClick={() => addSection(s)} data-testid={`coding-agent-planner-section-${s}`}>{t(SECTION_KEY[s])}</button>
                  ))}
                </div>
              )}
            </div>
            <Segments
              label={t("codingAgent.planner.viewLabel")}
              value={view}
              onPick={setView}
              options={[
                { id: "write", label: t("codingAgent.planner.viewWrite"), testId: "coding-agent-planner-view-write" },
                { id: "preview", label: t("codingAgent.planner.viewPreview"), testId: "coding-agent-planner-view-preview" },
              ]}
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              data-testid="coding-agent-planner-file"
              onChange={(e) => { addImages(Array.from(e.target.files ?? [])); e.target.value = ""; }}
            />
          </div>

          {/* Clawdle: attach a canvas, sketch on a new one, generate into one */}
          {clawdleOpen && (
            <div role="group" aria-label={t("codingAgent.planner.toolClawdle")} className="pl-strip" data-testid="coding-agent-planner-clawdle">
              <Select
                value={canvasPick}
                onChange={(e) => setCanvasPick(e.target.value)}
                aria-label={t("codingAgent.planner.clawdlePick")}
                title={t("codingAgent.planner.clawdlePick")}
                testId="coding-agent-planner-clawdle-canvas"
              >
                <option value="current">{t("codingAgent.planner.clawdleCurrent")}</option>
                {canvases?.map((c) => (
                  <option key={c.id} value={c.id}>{c.title || c.id}</option>
                ))}
              </Select>
              <Button small icon="add_photo_alternate" onMouseDown={keepSelection} onClick={attachPicked} disabled={clawdleBusy !== null} testId="coding-agent-planner-clawdle-attach">{t("codingAgent.planner.clawdleAttach")}</Button>
              <Button small icon="draw" onMouseDown={keepSelection} onClick={() => void openSketch()} disabled={clawdleBusy !== null} testId="coding-agent-planner-clawdle-new">{t("codingAgent.planner.clawdleNew")}</Button>
              {/* Its own line when the row is tight, so the prompt is never cut short. */}
              <div className="pl-draw">
                <Field
                  type="text"
                  value={genPrompt}
                  onChange={(e) => setGenPrompt(e.target.value)}
                  // Enter generates; it must not submit the planner's form (Create).
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void generateIntoCanvas(); } }}
                  maxLength={2000}
                  placeholder={t("codingAgent.planner.clawdlePrompt")}
                  aria-label={t("codingAgent.planner.clawdlePrompt")}
                  testId="coding-agent-planner-clawdle-prompt"
                />
                <Button small icon="auto_awesome" onMouseDown={keepSelection} onClick={() => void generateIntoCanvas()} disabled={clawdleBusy !== null || !genPrompt.trim()} testId="coding-agent-planner-clawdle-generate">
                  {t(clawdleBusy === "generate" ? "codingAgent.planner.clawdleGenerating" : "codingAgent.planner.clawdleGenerate")}
                </Button>
              </div>
            </div>
          )}
          {sketch && (
            <div className="pl-strip" data-testid="coding-agent-planner-clawdle-offer">
              <Icon name="draw" />
              <span className="pl-grow">{t("codingAgent.planner.clawdleOffer")}</span>
              <Button small icon="add_photo_alternate" onMouseDown={keepSelection} onClick={() => void attachSketch()} disabled={clawdleBusy !== null} testId="coding-agent-planner-clawdle-offer-attach">{t("codingAgent.planner.clawdleOfferAttach")}</Button>
              <Button kind="quiet" small only icon="close" onClick={() => setSketch(null)} aria-label={t("clawdle.dismiss")} title={t("clawdle.dismiss")} testId="coding-agent-planner-clawdle-offer-dismiss" />
            </div>
          )}

          {/* The brief */}
          <label className="k-sr" htmlFor="coding-agent-planner-brief">
            {t(mode === "existing" ? "codingAgent.newNextLabel" : "codingAgent.planner.briefLabel")}
          </label>
          <textarea
            id="coding-agent-planner-brief"
            ref={editorRef}
            value={brief}
            onChange={(e) => { setBrief(e.target.value); setError(null); }}
            onKeyDown={onEditorKeyDown}
            onPaste={onPaste}
            placeholder={t(mode === "existing" ? "codingAgent.planner.briefPlaceholderExisting" : "codingAgent.planner.briefPlaceholder")}
            spellCheck
            // Two ids for the one editor: what a new app should be, and what an
            // existing project's next run should do.
            data-testid={mode === "existing" ? "coding-agent-new-next" : "coding-agent-new-what"}
            hidden={view === "preview"}
            className="pl-text"
          />
          {view === "preview" && (
            <div className="pl-text pl-preview" data-testid="coding-agent-planner-preview">
              {brief.trim() ? renderText(brief, t("chat.table")) : <p>{t("codingAgent.planner.previewEmpty")}</p>}
            </div>
          )}

          {/* The pictures */}
          {images.length > 0 && (
            <ul className="pl-pictures" data-testid="coding-agent-planner-images">
              {images.map((img, i) => (
                <li key={img.key} data-testid="coding-agent-planner-image">
                  <button
                    type="button"
                    className="pl-picture"
                    onMouseDown={keepSelection}
                    onClick={() => edit((v, s, e) => insertText(v, s, e, imageToken(i + 1)))}
                    title={t("codingAgent.planner.imageInsert", { n: i + 1 })}
                    aria-label={t("codingAgent.planner.imageInsert", { n: i + 1 })}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- a staged picture on the box, not a page asset */}
                    <img src={img.previewUrl ?? (img.path ? mediaUrl(img.path) : undefined)} alt={img.name} draggable={false} className={img.uploading ? "opacity-40" : undefined} />
                    {img.uploading && <span role="img" aria-label={t("codingAgent.planner.imageUploading")}><Icon name="" spin /></span>}
                  </button>
                  <span className="pl-number">{i + 1}</span>
                  <button
                    type="button"
                    className="pl-remove"
                    onClick={() => removeImage(img.key)}
                    aria-label={t("codingAgent.planner.imageRemove", { name: img.name })}
                    title={t("codingAgent.planner.imageRemove", { name: img.name })}
                    data-testid="coding-agent-planner-image-remove"
                  >
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="pl-line k-small">
            <span>{t("codingAgent.planner.imagesHint")}</span>
            <span data-testid="coding-agent-planner-count">
              <span data-over={over ? "" : undefined}>{count.toLocaleString()}</span> / {maxTaskChars.toLocaleString()}
            </span>
          </div>
        </div>

        {/* ── Side panel: the plan check and the starter (new app only), the switches ── */}
        <aside className="pl-side">
          {mode === "new" && (
            <Section bare title={t("codingAgent.planner.checksTitle")} action={<span className="k-small" data-testid="coding-agent-planner-score">{score}/3</span>} testId="coding-agent-planner-checks">
              <Bar percent={(score / 3) * 100} />
              <ul className="pl-checks">
                {CHECK_ROWS.map((row) => {
                  const ok = checks[row.id];
                  const act = row.section
                    ? () => addSection(row.section as PlanSection)
                    : () => fileInputRef.current?.click();
                  return (
                    <li key={row.id}>
                      <button type="button" onClick={ok ? undefined : act} disabled={ok} data-testid={`coding-agent-planner-check-${row.id}`} data-ok={ok ? "true" : "false"}>
                        <Icon name={ok ? "check_circle" : "radio_button_unchecked"} />
                        <span>{row.label}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              <p className="k-small">{t("codingAgent.planner.checksHint")}</p>
            </Section>
          )}

          {mode === "new" && (
            <div className="pl-fields">
              <div className="k-field">
                <label htmlFor={`${ids}-template`} className="k-field-label">{t("codingAgent.newTemplateLabel")}</label>
                <select id={`${ids}-template`} value={template} onChange={(e) => setTemplate(e.target.value as NewAppTemplate)} data-testid="coding-agent-new-template" className={SELECT}>
                  {NEW_APP_TEMPLATES.map((tpl) => (
                    <option key={tpl} value={tpl}>
                      {t(NEW_APP_TEMPLATE_LABEL[tpl])}
                    </option>
                  ))}
                </select>
              </div>
              <Field type="text" label={t("codingAgent.newStackLabel")} value={stack} onChange={(e) => setStack(e.target.value)} maxLength={100} placeholder={t("codingAgent.newStackPlaceholder")} testId="coding-agent-new-stack" />
            </div>
          )}

          <Section title={t("codingAgent.planner.howTitle")} testId="coding-agent-new-toggles">
            <Row label={t("codingAgent.newTeamSwitch")} help={t("codingAgent.newTeamHint")}><Switch on={team} onChange={toggleTeam} label={t("codingAgent.newTeamSwitch")} testId="coding-agent-new-team" /></Row>
            <Row label={t("codingAgent.newUltracodeSwitch")} help={t("codingAgent.newUltracodeHint")}><Switch on={ultracode} onChange={toggleUltracode} label={t("codingAgent.newUltracodeSwitch")} testId="coding-agent-new-ultracode" /></Row>
            <Row label={t("codingAgent.planner.planFirstSwitch")} help={t("codingAgent.planner.planFirstHint")}><Switch on={planFirst} onChange={togglePlanFirst} label={t("codingAgent.planner.planFirstSwitch")} testId="coding-agent-new-plan-first" /></Row>
          </Section>
        </aside>
      </div>

      {/* ── Foot: what went wrong, the draft, the buttons ── */}
      <div className="pl-foot">
        {error ? (
          <p className="k-small" data-bad="" role="alert" data-testid="coding-agent-new-error">{error}</p>
        ) : savedAt ? (
          <p className="k-small" data-testid="coding-agent-planner-saved"><Icon name="cloud_done" />{t("codingAgent.planner.draftSaved")}</p>
        ) : (
          <p className="k-small pl-hint">{t("codingAgent.planner.shortcutHint")}</p>
        )}
        <Button onClick={clearAll} tone={clearArmed ? "bad" : undefined} testId="coding-agent-planner-clear">{t(clearArmed ? "codingAgent.planner.clearConfirm" : "codingAgent.planner.clear")}</Button>
        <Button onClick={onClose} testId="coding-agent-new-cancel">{t("cancel")}</Button>
        <Button type="submit" kind="main" disabled={uploading} testId="coding-agent-new-create">
          {t(planFirst ? "codingAgent.planner.askForPlan" : team ? "codingAgent.newStartTeam" : mode === "existing" ? "codingAgent.newContinue" : "codingAgent.newCreate")}
        </Button>
      </div>
    </form>
  );
}
