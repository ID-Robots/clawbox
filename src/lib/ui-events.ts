// Window-level CustomEvent names shared between page.tsx and components.
// Defining them in one place avoids typo drift between the dispatch and
// listen sites.

import { HARNESS_TEST_PROJECT, HARNESS_TEST_TASK } from "./coding-agent-harness-test";

export const OPEN_APP_EVENT = "clawbox:open-app";
export const FIX_ERROR_EVENT = "clawbox:fix-error";
/**
 * "Send this as the owner's next chat turn."
 *
 * The Coding Agent app's New wizard ends here rather than at the run route:
 * the assistant is the party that scaffolds, delegates and verifies, and the
 * owner continues the conversation in the chat they were handed to. Same
 * shape as FIX_ERROR_EVENT — ChatPopup queues the text through the one send
 * path it has, and page.tsx opens the popup so the owner can watch.
 *
 * Both are the owner's own message: sent while the assistant waits on a
 * question card, they take that question back, as a typed one does (TASK-3977).
 */
export const CHAT_MESSAGE_EVENT = "clawbox:chat-message";

/**
 * "Open the mascot chat and put the New app card in it."
 *
 * The card composes one message and hands it to the assistant, so the chat is
 * where it belongs: the Coding Agent window used to host the same form inline,
 * which meant two places asked for a new app and only one of them could show
 * the reply. The Coding Agent's button is a hand-off now, not a second form.
 */
export const NEW_APP_EVENT = "clawbox:new-app";

/** What the Create App card should open on: an existing project, and whether the work is for a team. */
export interface NewAppCardOptions {
  /** The absolute directory of a project to preselect in the existing-project mode. */
  project?: string;
  /** Compose the message for a coding TEAM (coding_team_run) rather than one run. */
  team?: boolean;
  /** A Clawdle canvas to attach as a picture of the plan (Clawdle's Use as app idea). */
  canvasId?: string;
}

/** Ask the desktop to open the chat with the New app card. */
export function openNewAppCard(opts: NewAppCardOptions = {}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<NewAppCardOptions>(NEW_APP_EVENT, { detail: opts }));
}
export const OPEN_SETTINGS_SECTION_EVENT = "clawbox:open-settings-section";

/**
 * "Open the Coding Agent app on this run's page."
 *
 * Two handoffs, like the settings section: the `window` property survives a
 * COLD open (the app's listener mounts after this fires), the event reaches
 * an app already on screen. The finish card's Open button ends here rather
 * than at a bare `openApp("coding")`, which dropped the owner on the home
 * page and left them to find the run.
 */
export const OPEN_CODING_RUN_EVENT = "clawbox:open-coding-run";

/** How the run should open: `maximize` brings the window full-screen. */
export interface OpenCodingRunOptions {
  maximize?: boolean;
}

type PendingRunWindow = Window & { __clawboxPendingCodingRun?: unknown };

/**
 * A cold open applies only the most recent of the run, team and decision
 * handoffs: each one clears the other two slots before it parks its own, so a
 * decision parked before a run's notification tap cannot open over the run.
 */
function clearPendingCoding(): void {
  const w = window as PendingRunWindow & PendingTeamWindow & PendingDecisionWindow;
  delete w.__clawboxPendingCodingRun;
  delete w.__clawboxPendingCodingTeam;
  delete w.__clawboxPendingCodingDecision;
}

/** The handoff WITHOUT opening the app — for a desktop that opens it itself. */
export function handoffCodingRun(runId: string): void {
  if (typeof window === "undefined") return;
  clearPendingCoding();
  const w = window as PendingRunWindow;
  w.__clawboxPendingCodingRun = runId;
  window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId } }));
}

/**
 * Open the Coding Agent app on a run. `maximize` opens (or brings) the window
 * full-screen for a caller that wants that; the chat's View button does NOT
 * ask for it — the run's page opens in the window's own size and place, so a
 * window the owner has sized is left as they left it. (The page's separate
 * Live view is gone: the run page itself carries the browser preview, the
 * terminal and the timeline.)
 */
export function dispatchOpenCodingRun(runId: string, opts: OpenCodingRunOptions = {}): void {
  if (typeof window === "undefined") return;
  handoffCodingRun(runId);
  dispatchOpenApp("coding", { maximize: opts.maximize });
}

/** The run handed off before the app mounted, taken exactly once. */
export function takePendingCodingRun(): string | null {
  if (typeof window === "undefined") return null;
  const w = window as PendingRunWindow;
  const id = typeof w.__clawboxPendingCodingRun === "string" ? w.__clawboxPendingCodingRun : null;
  delete w.__clawboxPendingCodingRun;
  return id;
}

/**
 * "Open the Coding Agent app on this TEAM."
 *
 * The run trio above, for a coding team: the chat's team card and the
 * desktop's team finish card end here, and the app opens on the team rather
 * than on its home. The same two handoffs — the `window` slot survives a
 * cold open, the event reaches an app already on screen — and the same
 * take-once read on the app's side. The app opens the team's own page
 * (CodingTeamPage, since the redesign's step 5), its project behind it.
 */
export const OPEN_CODING_TEAM_EVENT = "clawbox:open-coding-team";

type PendingTeamWindow = Window & { __clawboxPendingCodingTeam?: unknown };

/** The handoff WITHOUT opening the app — for a desktop that opens it itself. */
export function handoffCodingTeam(teamId: string): void {
  if (typeof window === "undefined") return;
  clearPendingCoding();
  const w = window as PendingTeamWindow;
  w.__clawboxPendingCodingTeam = teamId;
  window.dispatchEvent(new CustomEvent(OPEN_CODING_TEAM_EVENT, { detail: { teamId } }));
}

/** Open the Coding Agent app on a team, in the window's own size and place — never maximized, like the run's. */
export function dispatchOpenCodingTeam(teamId: string): void {
  if (typeof window === "undefined") return;
  handoffCodingTeam(teamId);
  dispatchOpenApp("coding");
}

/** The team handed off before the app mounted, taken exactly once. */
export function takePendingCodingTeam(): string | null {
  if (typeof window === "undefined") return null;
  const w = window as PendingTeamWindow;
  const id = typeof w.__clawboxPendingCodingTeam === "string" ? w.__clawboxPendingCodingTeam : null;
  delete w.__clawboxPendingCodingTeam;
  return id;
}

/**
 * "Open the Coding Agent app on its decision inbox, at this entry."
 *
 * The team pair above, for an entry of the decision inbox
 * (src/lib/coding-decisions.ts): the desktop's decision card ends here. The
 * `window` slot survives a cold open, the event reaches an app already on
 * screen, and the app takes the slot once.
 */
export const OPEN_CODING_DECISION_EVENT = "clawbox:open-coding-decision";

type PendingDecisionWindow = Window & { __clawboxPendingCodingDecision?: unknown };

/** The handoff WITHOUT opening the app — for a desktop that opens it itself. */
export function handoffCodingDecision(decisionId: string): void {
  if (typeof window === "undefined") return;
  clearPendingCoding();
  const w = window as PendingDecisionWindow;
  w.__clawboxPendingCodingDecision = decisionId;
  window.dispatchEvent(new CustomEvent(OPEN_CODING_DECISION_EVENT, { detail: { decisionId } }));
}

/** The entry handed off before the app mounted, taken exactly once. */
export function takePendingCodingDecision(): string | null {
  if (typeof window === "undefined") return null;
  const w = window as PendingDecisionWindow;
  const id = typeof w.__clawboxPendingCodingDecision === "string" ? w.__clawboxPendingCodingDecision : null;
  delete w.__clawboxPendingCodingDecision;
  return id;
}

/**
 * "An entry of the decision inbox opened or closed" — the desktop hears it off
 * the notice ring (a `coding_decision` notice). An open Coding Agent window
 * with nothing live has no poll of its own, so this is what makes its inbox
 * and its header count move. A signal, not data: the listener re-asks the
 * decisions route.
 */
export const CODING_DECISION_CHANGED_EVENT = "clawbox:coding-decision-changed";

export function notifyCodingDecisionChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(CODING_DECISION_CHANGED_EVENT));
}

/** Subscribe to "a decision changed" and return the unsubscribe. */
export function onCodingDecisionChanged(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(CODING_DECISION_CHANGED_EVENT, listener);
  return () => window.removeEventListener(CODING_DECISION_CHANGED_EVENT, listener);
}



/**
 * "The chat's model or provider selection changed."
 *
 * The OpenClaw-side counterpart to `HERMES_MODEL_STATE_EVENT`, and a signal
 * rather than data for the same reason: every listener re-asks the server.
 * Named here because it has three listen sites and an emit site in three
 * different files — as a bare string, a rename in one of them would leave the
 * others silently deaf, with the capability stale until a page reload.
 */
export const CHAT_MODEL_STATE_EVENT = "clawbox:chat-model-state-changed";

/**
 * What the desktop is asked for: which app, whether its window should be
 * maximized, whether a window of its own is wanted even while one is up,
 * and what rides on that window's record — strings only, the way a
 * Terminal's command does (the Files app's starting folder).
 */
export interface OpenAppDetail {
  appId: string;
  maximize?: boolean;
  forceNew?: boolean;
  meta?: Record<string, string>;
}

export interface OpenAppOptions {
  maximize?: boolean;
  forceNew?: boolean;
  meta?: Record<string, string>;
}

export function dispatchOpenApp(appId: string, opts: OpenAppOptions = {}): void {
  if (typeof window === "undefined") return;
  const detail: OpenAppDetail = {
    appId,
    ...(opts.maximize ? { maximize: true } : {}),
    ...(opts.forceNew ? { forceNew: true } : {}),
    ...(opts.meta ? { meta: opts.meta } : {}),
  };
  window.dispatchEvent(new CustomEvent<OpenAppDetail>(OPEN_APP_EVENT, { detail }));
}

/**
 * Open Settings on a given section, whether or not the window is already up.
 *
 * Two handoffs, both load-bearing: the `window` property is read by
 * `SettingsApp` on mount and so survives a COLD open (its listener mounts
 * after this fires); the event reaches an already-open Settings window. This
 * is the sequence `page.tsx` open-a-section helpers also perform — named here
 * so the event string and the `__clawboxPendingSettingsSection` handoff live
 * in one place instead of drifting across each dispatch site.
 *
 * `focus` names a block inside the section to open and bring into view (the
 * closed set is `NOTIFY_ACTION_FOCUS` in src/lib/notify-action.ts); it rides
 * both handoffs beside the section, and SettingsApp ignores one it does not
 * know, exactly as it ignores an unknown section.
 */
export function dispatchOpenSettingsSection(section: string, focus?: string): void {
  if (typeof window === "undefined") return;
  handoffSettingsSection(section, focus);
  dispatchOpenApp("settings");
}

/**
 * The two handoffs above WITHOUT opening the app — for a page that is already
 * rendering Settings and only has to tell it which section: the standalone
 * `/app/settings?section=…` route, where there is no desktop to open a window
 * into and nothing listens for OPEN_APP_EVENT.
 */
export function handoffSettingsSection(section: string, focus?: string): void {
  if (typeof window === "undefined") return;
  const w = window as Window & { __clawboxPendingSettingsSection?: string; __clawboxPendingSettingsFocus?: string };
  w.__clawboxPendingSettingsSection = section;
  // Replaced by EVERY link, a plain one included: a focus left over from a
  // link Settings never took would otherwise ride along on the next cold open.
  if (focus) w.__clawboxPendingSettingsFocus = focus;
  else delete w.__clawboxPendingSettingsFocus;
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_SECTION_EVENT, { detail: focus ? { section, focus } : { section } }));
}

/**
 * "Open Settings → AI and start the ClawBox AI sign-in": the same offer the
 * ClawBox AI pitch card's Connect makes — ClawBox AI selected and its device
 * login started, so the owner lands on the code to enter rather than on a
 * list to search. SettingsApp listens for it; the `window` flag is the cold
 * open's handoff, taken by whichever of the two paths reads it first.
 */
export const OPEN_CLAWAI_OFFER_EVENT = "clawbox:open-clawai-offer";

export function dispatchClawaiSignIn(): void {
  if (typeof window === "undefined") return;
  (window as Window & { __clawboxPendingClawAiOffer?: boolean }).__clawboxPendingClawAiOffer = true;
  window.dispatchEvent(new Event(OPEN_CLAWAI_OFFER_EVENT));
  dispatchOpenSettingsSection("ai");
}

/** The query parameter `/app/settings` reads its opening section from. */
export const STANDALONE_SETTINGS_SECTION_PARAM = "section";

/**
 * True on `/app/<id>` — the page behind "Open in new tab", which a phone lands
 * on. It hosts ONE app and no desktop: nothing there listens for
 * OPEN_APP_EVENT or OPEN_SETTINGS_SECTION_EVENT, so a control that only
 * dispatches them is inert. A link that wants to reach Settings from that
 * page has to navigate to `standaloneSettingsHref()` instead.
 */
export function onStandaloneAppPage(): boolean {
  return typeof window !== "undefined" && window.location.pathname.startsWith("/app/");
}

/** Where the standalone Settings page opens on `section` — the one spelling
 *  of the address, shared by the link that navigates there and the page that
 *  reads it. */
export function standaloneSettingsHref(section: string): string {
  return `/app/settings?${STANDALONE_SETTINGS_SECTION_PARAM}=${encodeURIComponent(section)}`;
}

/**
 * Where an app lives on its own page — what a control on `/app/<id>` has to
 * NAVIGATE to, since `dispatchOpenApp` there reaches no desktop and does
 * nothing at all. The one spelling of that address, beside the Settings one.
 */
export function standaloneAppHref(appId: string, query?: Record<string, string>): string {
  const search = query ? `?${new URLSearchParams(query).toString()}` : "";
  return `/app/${encodeURIComponent(appId)}${search}`;
}

/** The query parameter `/app/clawdle` reads the canvas to open from (ClawdleApp). */
export const STANDALONE_CANVAS_PARAM = "canvas";

export interface FixErrorContext {
  source: string;
  message: string;
  details?: string;
}

export function dispatchFixError(ctx: FixErrorContext): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(FIX_ERROR_EVENT, { detail: ctx }));
}

export interface ChatMessageDetail {
  text: string;
  /** Where the chat cannot send it now, it stands in the message box (src/lib/use-kept-message.ts). */
  keep?: true;
}

export function dispatchChatMessage(text: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ChatMessageDetail>(CHAT_MESSAGE_EVENT, { detail: { text } }));
}

/** What `/app/settings` hands to `/app/clawbox`, taken once by the chat there. */
const ASKED_IN_CHAT_KEY = "clawbox-ask-in-chat";
/** It is for the page that opens next: left behind by a navigation that never arrived, it is nobody's message later. */
const ASKED_IN_CHAT_MS = 60_000;

/**
 * Open the chat and send `text` as the person's message; where it cannot go now
 * it is in the message box. On an app's own page there is no chat beside it, so
 * the chat's own page opens with it.
 */
export function askInChat(text: string): void {
  if (typeof window === "undefined") return;
  if (onStandaloneAppPage()) {
    try { window.sessionStorage.setItem(ASKED_IN_CHAT_KEY, JSON.stringify({ text, at: Date.now() })); } catch { /* the chat opens without it */ }
    window.location.assign(standaloneAppHref("clawbox"));
    return;
  }
  window.dispatchEvent(new CustomEvent<ChatMessageDetail>(CHAT_MESSAGE_EVENT, { detail: { text, keep: true } }));
}

/** The words `askInChat` left for this page, taken exactly once. */
export function takeAskedInChat(): string | null {
  try {
    const left = window.sessionStorage.getItem(ASKED_IN_CHAT_KEY);
    window.sessionStorage.removeItem(ASKED_IN_CHAT_KEY);
    const asked = JSON.parse(left ?? "null") as { text: string; at: number } | null;
    return asked && Math.abs(Date.now() - asked.at) < ASKED_IN_CHAT_MS ? asked.text : null;
  } catch {
    return null;
  }
}

/**
 * "Open the chat — and put these words in the composer, UNSENT."
 *
 * The run page's **Message in chat** (and the agent chart's panel) end here
 * rather than at a text box of their own: the chat composes, the app shows
 * (the 2026-10-30 redesign). `page.tsx` opens the popup; `ChatPopup` seeds
 * its composer with `draft` and focuses it, and NOTHING is sent until the
 * owner presses Send — a draft is a draft. `dispatchChatMessage` stays for a
 * prompt that needs no editing.
 */
export const OPEN_CHAT_EVENT = "clawbox:open-chat";

export interface OpenChatDetail {
  /** Words for the composer, left for the owner to finish and send. */
  draft?: string;
}

export function dispatchOpenChat(opts: OpenChatDetail = {}): void {
  if (typeof window === "undefined") return;
  const detail: OpenChatDetail = opts.draft ? { draft: opts.draft } : {};
  window.dispatchEvent(new CustomEvent<OpenChatDetail>(OPEN_CHAT_EVENT, { detail }));
}

/**
 * "Open the chat with this file attached — UNSENT."
 *
 * Clawdle's **Ask in chat** ends here (TASK-2881): the canvas's PNG is staged
 * through `/setup-api/chat/attachments` first, so what travels is the staged
 * copy's `name` and `path` (the path a turn names); `preview` is the bytes,
 * for the strip's thumbnail only. `page.tsx` opens the popup; ChatPopup and
 * ChatApp add the file to their own attachments and focus the composer, and
 * NOTHING is sent — the owner types the question. A box whose harness cannot
 * look at pictures (`canAttachImages`) says so in the composer instead.
 */
export const CHAT_ATTACH_EVENT = "clawbox:chat-attach";

export interface ChatAttachDetail {
  /** The staged file's name, as the strip shows it. */
  name: string;
  /** The staged copy's absolute path (chat/attachments' answer). */
  path: string;
  /** Its MIME type. */
  type: string;
  /** The bytes, for a thumbnail; never uploaded again. */
  preview?: Blob;
}

export function dispatchChatAttachment(file: ChatAttachDetail): void {
  if (typeof window === "undefined") return;
  const path = typeof file.path === "string" ? file.path.trim() : "";
  if (!path) return;
  const name = typeof file.name === "string" && file.name.trim() ? file.name.trim() : path.split("/").pop() || path;
  const detail: ChatAttachDetail = {
    name,
    path,
    type: typeof file.type === "string" && file.type ? file.type : "application/octet-stream",
    ...(file.preview ? { preview: file.preview } : {}),
  };
  window.dispatchEvent(new CustomEvent<ChatAttachDetail>(CHAT_ATTACH_EVENT, { detail }));
}

/** The starter a new app is scaffolded from — initProject's two templates. */
/** The wizard's starters, in the order the select shows them; "nextjs" is the default. */
export type NewAppTemplate = "nextjs" | "react" | "app" | "blank";
export const NEW_APP_TEMPLATES: readonly NewAppTemplate[] = ["nextjs", "react", "app", "blank"];
export const DEFAULT_NEW_APP_TEMPLATE: NewAppTemplate = "nextjs";

/**
 * What "scaffold it" means per starter. The two static ones are code projects
 * (initProject's templates, built into one HTML file on the desktop). The two
 * framework starters are real git folders under the owner's project folder,
 * served from a port — the desktop registers them as web apps pointing at
 * that address, since a Next.js or Vite build cannot be inlined into one file.
 */
/**
 * Every template scaffolds into a NEW GIT FOLDER UNDER THE OWNER'S PROJECT
 * FOLDER — never as a "code project".
 *
 * A code project lives at data/code-projects/<id>, which is inside ClawBox's
 * own checkout. Three things went wrong there, all visible on the project page:
 * `git` in that folder resolves to ClawBox's repository, so the project showed
 * the PRODUCT's branch, its 1600 commits and its remote as if they were the
 * app's; the Back up button would have pushed the product; and the work was in
 * a directory the owner never browses. The two single-file templates keep their
 * simple shape — one HTML file, or an HTML/CSS/JS trio — they just get a folder
 * of their own like everything else.
 */
const SCAFFOLD_SENTENCE: Record<NewAppTemplate, string> = {
  nextjs: "Scaffold it as a Next.js full-stack app (App Router, TypeScript, Bun) in a new git folder under my project folder, build it with the coding agent, run it on a free local port under the base path /apps/<folder> (basePath in next.config), write a clawbox.json at the root naming the app, that port and the command that starts the server (\"start\") so the box can start it, serve it at /apps/<folder>/ and put it on my desktop, verify it in the browser, and give it an icon.",
  react: "Scaffold it as a React app (Vite, TypeScript, Bun) in a new git folder under my project folder, build it with the coding agent, serve its production build on a free local port under the base path /apps/<folder> (base in vite.config), write a clawbox.json at the root naming the app, that port and the command that starts the server (\"start\") so the box can start it, serve it at /apps/<folder>/ and put it on my desktop, verify it in the browser, and give it an icon.",
  app: "Scaffold it as a small HTML/CSS/JS app in a new git folder under my project folder — not as a code project under ClawBox's own data directory — build it with the coding agent, verify it in the browser, and put it on my desktop with an icon.",
  blank: "Scaffold it as a single-page HTML app in a new git folder under my project folder — not as a code project under ClawBox's own data directory — build it with the coding agent, verify it in the browser, and put it on my desktop with an icon.",
};

export interface NewAppRequest {
  name: string;
  description: string;
  template: NewAppTemplate;
  /**
   * The owner's own stack, in their words ("Vue", "Svelte", "plain JS"), free
   * text. Empty or missing leaves the message exactly as the starter writes it.
   */
  stack?: string;
}

/**
 * The line a typed stack adds after the scaffold sentence: the stack replaces
 * the starter's framework, everything else that sentence asks for stays, and
 * the assistant passes it on to the coding agent. Empty for no stack.
 */
function stackLines(stack: string | undefined): string[] {
  const text = (stack ?? "").replace(/\s+/gu, " ").trim();
  if (!text) return [];
  const one = text.replace(/[.\s]+$/u, "") || text;
  return [`Build it with this stack: ${one}. Where the step above names a different framework or language, use this stack instead; keep everything else that step asks for, and name the stack in the task you give the coding agent.`];
}

/**
 * The Create card's two toggles (2026-10-30), as every prompt builder takes
 * them: run the work as a coding TEAM, and ask for the highest effort.
 */
export interface PromptOptions {
  /** The work goes to a coding team (coding_team_run) rather than one run. */
  team?: boolean;
  /**
   * The owner asked for the highest effort on this one: the prompt ends with
   * the sentence that tells the assistant to pass `effort: "ultracode"` to the
   * tool it starts the work with — a real parameter of coding_agent_run and
   * coding_team_run (the per-request override, src/lib/coding-effort.ts).
   */
  ultracode?: boolean;
  /**
   * Pictures the owner put in the Create planner (pasted, dropped or picked),
   * as the ABSOLUTE paths the chat's staging route wrote them to, in the
   * order the brief numbers them (`[image 1]` is the first). A path only
   * named in a task is never read by a run, so the prompt tells the assistant
   * how to hand them over (`referencesSentence`).
   */
  references?: readonly string[];
  /**
   * "Show me the plan first": the assistant writes the plan it would hand
   * the coding agent and waits for the owner's OK before starting anything.
   */
  planFirst?: boolean;
}

/**
 * The lines that name the planner's pictures and say how a run gets them:
 * `input_files` on coding_agent_run (the run's own copy, the only way a run
 * reads a file), or — for a team, whose tool takes no input files — a copy in
 * the project folder that the goal names. Empty for no pictures.
 */
export function referencesLines(paths: readonly string[] | undefined, tool: "coding_agent_run" | "coding_team_run"): string[] {
  const list = (paths ?? []).filter((p) => typeof p === "string" && p.trim());
  if (list.length === 0) return [];
  return [
    "",
    "Reference images (the brief calls them [image 1], [image 2], …):",
    // No colon after the name: `[image 1]: /path` is a Markdown link
    // definition, and the chat's bubble would draw the line as nothing.
    ...list.map((p, i) => `- [image ${i + 1}] ${p.trim()}`),
    tool === "coding_agent_run"
      ? `Give them to the run: pass these paths as input_files to coding_agent_run (comma-separated) — a path only written in the task is never read — and keep the [image N] names in the task so the run knows which is which.`
      : `A team's tool takes no input files, and its workers build in their own git worktrees of the team's branch, which only hold what is COMMITTED: copy these pictures into a "design" folder in the project and commit them before you start coding_team_run, then name them by those project paths in the goal.`,
  ];
}

/** The closing line of a prompt whose "plan first" switch was on. */
export const PLAN_FIRST_SENTENCE =
  "Before you start anything, reply with the plan you would hand the coding agent — the tasks, the order, how each is verified — and wait for my OK. Start the work only after I approve it (with any changes I ask for).";

/**
 * The owner's brief, as the opening of a prompt. One line reads as the end of
 * the sentence that introduces it (the shape every prompt had before the
 * planner); a multi-line brief — headings, lists, a checklist — is quoted as a
 * block under that sentence, so its structure reaches the assistant intact.
 */
function briefLines(intro: string, brief: string): string[] {
  const trimmed = brief.trim();
  if (!trimmed.includes("\n")) {
    // One sentence, whatever punctuation the owner typed: strip a trailing
    // full stop so the description does not end "...timer.." after ours. A
    // brief that is nothing but periods keeps what the owner typed.
    const one = trimmed.replace(/[.\s]+$/u, "") || trimmed;
    return [`${intro}: ${one}.`];
  }
  return [`${intro}. The brief:`, "", trimmed, ""];
}

/**
 * The closing sentence of a prompt whose Ultracode toggle was on. Named for
 * the tool the prompt asks for, so the assistant is told where the argument
 * goes rather than left to guess; exported so the card's test can pin it.
 */
export function ultracodeSentence(tool: "coding_agent_run" | "coding_team_run"): string {
  return `The owner asked for the highest effort on this one: pass effort "ultracode" to ${tool} when you start it.`;
}

/** The new-app prompt's extra line when the team toggle is on: the scaffold stays, the build goes to a team. */
const NEW_APP_TEAM_SENTENCE =
  "Once the folder is scaffolded, start the work as a coding TEAM with coding_team_run in that folder (its directory), with the description above as the goal — the planner splits it into tasks, workers do them and a reviewer checks each; do not start single runs for the parts yourself.";

/**
 * The one message the New wizard hands to the chat.
 *
 * English on purpose, like buildFixErrorPrompt: it is addressed to the
 * assistant, not shown as UI copy, and it names the steps the assistant has
 * tools for — code_project_init, coding_agent_run, the browser, the desktop
 * — so the request lands as a plan rather than a wish. The template is named
 * the way code_project_init's argument is spelled.
 */
export function buildNewAppPrompt(req: NewAppRequest, opts: PromptOptions = {}): string {
  const name = req.name.trim();
  const tool = opts.team ? "coding_team_run" : "coding_agent_run";
  return [
    ...briefLines(`Create a new ClawBox app called "${name}"`, req.description),
    SCAFFOLD_SENTENCE[req.template],
    ...stackLines(req.stack),
    // With the team toggle on the scaffold is still the assistant's; the
    // build itself goes to a team in the folder it made.
    ...(opts.team ? [NEW_APP_TEAM_SENTENCE] : []),
    ...referencesLines(opts.references, tool),
    ...(opts.ultracode ? [ultracodeSentence(tool)] : []),
    ...(opts.planFirst ? [PLAN_FIRST_SENTENCE] : []),
  ].join("\n");
}

/**
 * The one message "Test in the chat" (Settings' owner tools) and "Try it in
 * the chat" (the wizard's last step) hand to the chat.
 *
 * English and addressed to the assistant, like buildNewAppPrompt. Until the
 * 2026-10-30 redesign both buttons posted to `coding-agent/browse` and
 * `coding-agent/run` from the app itself; now the assistant does what the
 * app did — makes the scratch folder inside the owner's default project
 * folder and starts ONE run there with the canned task — so the run shows up
 * where every other run does: as a card in the chat. The folder is named
 * BARE on purpose: the run resolver reads a bare name as "inside the default
 * project folder", which keeps the default the one place that decides where
 * "inside" is.
 */
export function buildHarnessTestPrompt(): string {
  return [
    "Run the coding agent's harness self-test for me.",
    `Inside my default project folder, create a folder named "${HARNESS_TEST_PROJECT}" if it is not there yet, then start exactly one coding run in it with coding_agent_run, directory "${HARNESS_TEST_PROJECT}", and this task, word for word:`,
    HARNESS_TEST_TASK,
    "Tell me when the run has started; when it finishes, tell me what it built and what the browser description confirmed.",
  ].join("\n");
}

/** An existing project the wizard can point the next run at — the projects route's row, trimmed. */
export interface ResumeProjectRequest {
  name: string;
  directory: string;
  kind: "folder" | "codeProject";
  /** For a code project: its id under data/code-projects, what code_project_build takes. */
  folder: string;
  /** What the next run should do, in the owner's words. */
  instructions: string;
  /** The newest run that worked in this folder, if any has. */
  latestRun?: { id: string; status: string; task: string } | null;
}

/**
 * The one message the wizard hands to the chat for an EXISTING project.
 *
 * English, addressed to the assistant like buildNewAppPrompt, and it names
 * the steps that make a second run pick up where the first left off: the
 * folder (never a fresh scaffold), the last run's summary and the commits
 * before any change, the verification and commit after, and — for a code
 * project — the rebuild that puts the result back on the desktop.
 */
export function buildResumeProjectPrompt(req: ResumeProjectRequest, opts: PromptOptions = {}): string {
  const last = req.latestRun;
  const lastTask = last ? last.task.trim().split(/\r?\n/)[0].slice(0, 160) : "";
  const lines = [
    ...briefLines(`Continue the existing ClawBox project "${req.name.trim()}" in ${req.directory}`, req.instructions),
    `Start a coding agent run in that folder (coding_agent_run with directory "${req.directory}") — do not scaffold a new project.`,
    last
      ? `Its last run (${last.id}, ${last.status}) was: "${lastTask}". Read that run's summary and the project's recent commits before changing anything, so this run picks up where it left off.`
      : "Read the project's recent commits and its files before changing anything, so this run picks up where the last work left off.",
    req.kind === "codeProject"
      ? `This is a code project (id "${req.folder}"): when the run is done, rebuild it with code_project_build so the desktop app shows the change.`
      : "When the run is done, tell me what changed, what was verified, and what is left for the next run.",
  ];
  if (req.kind === "codeProject") lines.push("Then tell me what changed, what was verified, and what is left for the next run.");
  lines.push(...referencesLines(opts.references, "coding_agent_run"));
  if (opts.ultracode) lines.push(ultracodeSentence("coding_agent_run"));
  if (opts.planFirst) lines.push(PLAN_FIRST_SENTENCE);
  return lines.join("\n");
}

/**
 * The message that asks the assistant for a coding TEAM on an existing
 * project — the multi-agent shape (coding_team_run): a planner splits the
 * goal, workers do the parts one after another, a reviewer checks each. The
 * project page's "Plan with the assistant" button opens the Create App card
 * with the team switch on, and this is what the card then hands the chat.
 */
export function buildTeamProjectPrompt(req: Omit<ResumeProjectRequest, "latestRun">, opts: PromptOptions = {}): string {
  // Trailing periods come off so the sentence reads as one; a goal that is
  // nothing but periods keeps what the owner typed rather than becoming an
  // empty request.
  const target = req.kind === "codeProject" ? `project_id "${req.folder}"` : `directory "${req.directory}"`;
  return [
    ...briefLines(`Run a coding TEAM on the existing ClawBox project "${req.name.trim()}" in ${req.directory}`, req.instructions),
    `Start it with coding_team_run (${target}) — the planner reads the folder and splits the goal into tasks, workers do them one after another, and a reviewer checks each result. Do not start single runs for the parts yourself.`,
    // How the assistant hears that the team finished differs per edition (a
    // chat line on OpenClaw, the desktop on Hermes: TEAM_SETTLE_WORD in
    // mcp/tools/coding-agent.ts), and this prompt knows no edition — the tool
    // reply says it, so the prompt points there rather than promising a line
    // a Hermes box never posts (the assistant would wait on it for ever).
    "Tell me when it is running, and do not poll it — the coding_team_run reply says how you will hear that it finished; then read coding_team_status and summarise what each task did and what was verified.",
    ...(req.kind === "codeProject" ? ["When the team is done, rebuild the code project with code_project_build so the desktop app shows the change."] : []),
    ...referencesLines(opts.references, "coding_team_run"),
    ...(opts.ultracode ? [ultracodeSentence("coding_team_run")] : []),
    ...(opts.planFirst ? [PLAN_FIRST_SENTENCE] : []),
  ].join("\n");
}

export function buildFixErrorPrompt(ctx: FixErrorContext): string {
  const lines = [
    `I just hit an error in the ${ctx.source || "ClawBox UI"}. Please investigate why and fix it.`,
    "",
    "Error message:",
    ctx.message,
  ];
  if (ctx.details) lines.push("", "Extra context:", ctx.details);
  lines.push(
    "",
    // Deliberately does NOT name units. It used to say `journalctl -u
    // clawbox-setup -u clawbox-gateway`, and clawbox-gateway does not exist on
    // Hermes — install removes and masks it — so on that edition the command
    // read an empty log and never mentioned clawbox-hermes-dashboard, which is
    // the one holding the answer. This module is bundled into the browser, so
    // it cannot read the root-owned edition file to pick the right list.
    //
    // It does not need to: the agent has `logs_tail`, whose unit enum is
    // already built per edition in mcp/tools/system.ts. Pointing at the tool
    // instead of at a guessed command is both shorter and incapable of going
    // stale the next time the unit set changes.
    "Steps: read the relevant service logs with the `logs_tail` tool (it lists the services this device actually runs), check the failing command directly, and apply a concrete fix. Report back what you found and what you changed.",
  );
  return lines.join("\n");
}

/**
 * "The set of configured providers, or which one is default, changed."
 *
 * The EDITION-NEUTRAL signal. `HERMES_MODEL_STATE_EVENT` and
 * `CHAT_MODEL_STATE_EVENT` above each say the same thing for one harness, and
 * a listener that subscribed to only one of them went deaf on the other
 * edition — which is how the connection strip could sit on "Not connected"
 * after a successful sign-in on a box that had just connected.
 *
 * New emit sites should use `notifyProvidersChanged()` and new listen sites
 * `onProvidersChanged()`, which spans all three names so neither direction has
 * to know which harness it is running under.
 */
export const PROVIDERS_CHANGED_EVENT = "clawbox:providers-changed";

/**
 * "The device's Hermes provider set or selection changed."
 *
 * DEFINED HERE, not in the hook that used to own it, so that the module which
 * knows every provider signal does not have to import a React hook to name one
 * — that import would be a cycle, since the hook listens through this file.
 * `@/hooks/useHermesModelOptions` re-exports it, so its existing importers and
 * the test that pins its value are unaffected.
 */
export const HERMES_MODEL_STATE_EVENT = "clawbox:hermes-model-state-changed";

/** Emit the signal above. Call it wherever a provider configure SUCCEEDED. */
export function notifyHermesModelState(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(HERMES_MODEL_STATE_EVENT));
}

/**
 * Every name that means "re-ask the box about its providers".
 *
 * The two harness-specific names are included deliberately rather than migrated
 * away from: they have emit sites in components this feature does not touch,
 * and a listener that ignored them would be stale exactly where the old code
 * was already correct.
 */
const PROVIDER_SIGNAL_EVENTS = [
  PROVIDERS_CHANGED_EVENT,
  HERMES_MODEL_STATE_EVENT,
  CHAT_MODEL_STATE_EVENT,
] as const;

/**
 * Emit the signal above. Call it wherever a provider auth or default change
 * SUCCEEDED — a key saved, an OAuth flow approved, a provider removed, a new
 * default chosen.
 *
 * A signal, not data: every listener re-asks the server, because the write that
 * preceded this already dropped the server-side caches the answer comes from.
 * Passing the new state as `detail` would give each listener a second, older
 * source of truth to disagree with.
 */
export function notifyProvidersChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(PROVIDERS_CHANGED_EVENT));
}

/**
 * Subscribe to "providers changed", DEBOUNCED, and return the unsubscribe.
 *
 * Debounced because one user action legitimately emits more than once: saving a
 * key POSTs the credential and then the pairing, and both succeed, and both
 * notify. Undebounced, each listener then fired a duplicate round-trip — and on
 * a Jetson the provider status call is a `hermes` spawn, so the duplicate is
 * measured in seconds, not milliseconds.
 *
 * `events` narrows the set for the rare listener that must NOT wake on all
 * three. It exists for the model CATALOGUE, which is a fact about the box and
 * not about the chat's current selection: `CHAT_MODEL_STATE_EVENT` means "the
 * selection changed", and re-enumerating a catalogue for that would ask a
 * Jetson for a ~3-minute `openclaw models list` over a pick the customer made
 * from the list it already had. Narrowing stays an OPTION rather than a second
 * helper so the debounce, the unsubscribe and the pending-timer cancellation
 * below have exactly one implementation — the copy of them that briefly lived
 * in `useProviderCatalog` is what this parameter deletes.
 *
 * The debounce lives HERE, on the listen side, rather than inside
 * `notifyProvidersChanged`. An emitter-side debounce would collapse two
 * genuinely different writes from two different components into one, and the
 * second write's result would never be read. On this side each listener
 * coalesces only what it would itself have re-fetched.
 */
export const PROVIDER_SIGNAL_DEBOUNCE_MS = 150;

export function onProvidersChanged(
  listener: () => void,
  options: { debounceMs?: number; events?: readonly string[] } = {},
): () => void {
  if (typeof window === "undefined") return () => {};
  const wait = options.debounceMs ?? PROVIDER_SIGNAL_DEBOUNCE_MS;
  const names = options.events ?? PROVIDER_SIGNAL_EVENTS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onSignal = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      listener();
    }, wait);
  };
  for (const name of names) window.addEventListener(name, onSignal);
  return () => {
    // Cancel the pending call as well as unsubscribing: a listener that fires
    // after its component unmounted is a setState on a dead tree, and this is
    // the one place the timer is reachable.
    if (timer) clearTimeout(timer);
    for (const name of names) window.removeEventListener(name, onSignal);
  };
}

/**
 * "The coding agent's settings changed" — the switch, the folder, the effort,
 * a ceiling, or the GitHub account.
 *
 * Needed because the settings and the runs are two components now. While the
 * switch lived in the Coding Agent app, the app's On/Off chip, its readiness
 * checklist and a run's Backup button could not disagree with it; in Settings
 * the switch is a different window, and the app only re-reads the box on
 * mount and while a run is live. Without this, the owner flipped the switch
 * and came back to a window still saying Off.
 *
 * A signal, not data, for the reason `notifyProvidersChanged` gives: the
 * listener re-asks the routes, so there is one source of truth.
 */
export const CODING_AGENT_CHANGED_EVENT = "clawbox:coding-agent-changed";

/** Emit the signal above. Call it wherever a coding agent setting was SAVED
 *  — after the route answered, never on the click. */
export function notifyCodingAgentChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(CODING_AGENT_CHANGED_EVENT));
}

/** Subscribe to "coding agent changed" and return the unsubscribe. Undebounced:
 *  one save is one event, and a listener already coalesces its own fetches. */
export function onCodingAgentChanged(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(CODING_AGENT_CHANGED_EVENT, listener);
  return () => window.removeEventListener(CODING_AGENT_CHANGED_EVENT, listener);
}

/**
 * "Memory Shard's switch, or its setup, changed."
 *
 * The same need the coding agent's signal answers, for the same reason: the
 * switch lives on a settings page that can be open while a second Memory Shard
 * window — or the standalone /app/memory-shard on a phone — shows the On/Off
 * chip and the indexing buttons the switch governs. Without this the owner
 * switched it off in one window and the other kept offering "Index now".
 *
 * A signal, not data: the listener re-reads the status route, so there stays
 * one source of truth for what the box is doing.
 */
export const MEMORY_SHARD_CHANGED_EVENT = "clawbox:memory-shard-changed";

/** Emit the signal above — after the route answered, never on the click. */
export function notifyMemoryShardChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(MEMORY_SHARD_CHANGED_EVENT));
}

/** Subscribe to "memory shard changed" and return the unsubscribe. */
export function onMemoryShardChanged(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(MEMORY_SHARD_CHANGED_EVENT, listener);
  return () => window.removeEventListener(MEMORY_SHARD_CHANGED_EVENT, listener);
}

/**
 * "A coding run was just started, or just finished, somewhere this browser
 * can see."
 *
 * The chat's run cards (useCodingAgentActivity) probe the box once when the
 * chat opens and again when a coding-agent tool call passes through the chat
 * itself — nothing else, by design: an idle box is not polled. That left one
 * gap: a run the owner started from the Coding Agent app while the chat sat
 * open was never adopted, because nothing told the chat to look. This is
 * that signal. Deliberately NOT `CODING_AGENT_CHANGED_EVENT`, whose contract
 * is "a setting was SAVED" and whose listener in the app reloads the whole
 * window — the app emitting it on its own start would reload itself.
 *
 * A signal, not data, like the others here: the listener re-asks the runs
 * route, which is the one source of truth for what a run is doing.
 */
export const CODING_RUN_STARTED_EVENT = "clawbox:coding-run-started";

/**
 * What the desktop's ring notice said, when the signal comes from one
 * (TASK-3060): the run route's `phase` (starting, started, queued, failed) or
 * `settled` for a finish notice. The chat's cards go onto their quick start
 * beat for a start only, and just re-read for an ending. No detail is a start.
 */
export interface CodingRunEventDetail {
  phase?: string;
  runId?: string;
}

/** Emit the signal above. Call it once the run route has ANSWERED that a run
 *  is on its way (202), or when the desktop hears that one finished — never
 *  on the click. */
export function notifyCodingRunStarted(detail?: CodingRunEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(detail ? new CustomEvent<CodingRunEventDetail>(CODING_RUN_STARTED_EVENT, { detail }) : new Event(CODING_RUN_STARTED_EVENT));
}

/** Subscribe to "a coding run started" and return the unsubscribe. */
export function onCodingRunStarted(listener: (detail?: CodingRunEventDetail) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<CodingRunEventDetail | undefined>).detail;
    listener(detail && typeof detail === "object" ? detail : undefined);
  };
  window.addEventListener(CODING_RUN_STARTED_EVENT, handler);
  return () => window.removeEventListener(CODING_RUN_STARTED_EVENT, handler);
}

/**
 * "A coding TEAM was just started, or just settled, somewhere this browser
 * can see." The team's counterpart of CODING_RUN_STARTED_EVENT: the chat's
 * cards poll the team list on the same beat as the runs, and this is the
 * nudge that makes a team started from another device, or one the ring just
 * reported settled, show up before the next slow poll. A signal, not data:
 * the listener re-asks the team route.
 */
export const CODING_TEAM_CHANGED_EVENT = "clawbox:coding-team-changed";

/** Emit the signal above — once the team route has ANSWERED, or when the desktop hears a team settled; never on the click. */
export function notifyCodingTeamChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(CODING_TEAM_CHANGED_EVENT));
}

/** Subscribe to "a coding team changed" and return the unsubscribe. */
export function onCodingTeamChanged(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(CODING_TEAM_CHANGED_EVENT, listener);
  return () => window.removeEventListener(CODING_TEAM_CHANGED_EVENT, listener);
}

/**
 * Settings → Voice saved the spoken-replies switches:
 * `{ autoReply: boolean, autoPlayAll: boolean, shortSpoken?: boolean, engines }`.
 * The open chat listens so its next reply honours the new positions without a
 * reopen; a field that is absent leaves the chat's reading of it alone.
 * `shortSpoken` (Short spoken answers) is optional for that reason: a writer
 * from before it existed never names it, and must not switch it off.
 */
export const VOICE_SETTINGS_CHANGED_EVENT = "clawbox:voice-settings-changed";

/**
 * The owner chose another call engine or call voice in Settings → Voice. The
 * open chats re-read what a call would use (src/hooks/useCallReadiness.ts), so
 * the Call button comes and goes without a reload. No detail.
 */
export const CALL_SETTINGS_CHANGED_EVENT = "clawbox:call-settings-changed";

/**
 * Somebody said the wake phrase (src/components/WakeWord.tsx). `page.tsx` opens
 * the chat, and that chat starts the call as its own Call button would, as
 * soon as it can (`useChatCall`). No detail.
 */
export const CALL_REQUEST_EVENT = "clawbox:call-request";
/** How long that chat may take to connect before the call says why it cannot start. */
export const CALL_REQUEST_MS = 15_000;

/**
 * The ClawBox AI plan this box records moved — an upgrade or downgrade on the
 * portal while the box was running, seen by the status poll
 * (`use-clawbox-login`). What follows the plan re-reads on it: Settings → Voice
 * (the cloud voice comes with Max) among them. No detail.
 */
export const CLAWAI_PLAN_CHANGED_EVENT = "clawbox:clawai-plan-changed";

export function notifyClawaiPlanChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(CLAWAI_PLAN_CHANGED_EVENT));
}
