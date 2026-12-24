"use client";

import pantry from "../../../scripts/desktop-mockups/icons/pantry-list.png";
import plant from "../../../scripts/desktop-mockups/icons/plant-watch.png";
import { installDemoBox, type DemoBox } from "@/lib/chat-demo/backend";
import { installMockBox, mockToast } from "@/components/desk-mockup/mock-box";
import type { settingsBox } from "@/lib/holiday-demo/settings-box";
import type { AppBox } from "@/lib/holiday-demo/app-boxes";
import { appAddress, appPageAt } from "@/lib/holiday-demo/app-page";
import { withChatRuns } from "@/lib/holiday-demo/coding-box";
import { AppStream } from "@/lib/holiday-demo/app-stream";
import { ON_THE_BOX } from "@/lib/holiday-demo/store-box";
import { canvasPicture } from "@/lib/holiday-demo/clawdle-box";
import { ScreenLine } from "@/lib/holiday-demo/screen-line";
import { heldAddress } from "@/lib/holiday-demo/screenshot-box";

/**
 * One pretend box for the whole desktop (TASK-3849). The desktop mockup and the
 * chat demo each bring a box that takes the page's fetch, sockets and storage
 * for itself; here both are put up and every request goes to exactly one of
 * them: the chat's to `DemoBox`, the rest to the mockup's. Nothing goes on to
 * a server but the page's own code, fonts and pictures.
 */

const CHAT = /^\/setup-api\/(?:chat|gateway\/ws-config|hermes|anthropic|portal|tts|llamacpp|coding-agent|email|clawdle|trial|ai-models\/(?:catalog|usage|model-fallback))(?:\/|$)/;
const APP_PICTURES: Record<string, string> = { "plant-watch": plant.src, "pantry-list": pantry.src };

type Sockets = new (url: string) => WebSocket;
type Events = new (url: string) => EventSource;
const taken = () => ({ fetch: window.fetch, Socket: window.WebSocket as unknown as Sockets, Events: window.EventSource as unknown as Events });

export function installOneBox(box: DemoBox, locale: string, settings?: ReturnType<typeof settingsBox>, apps?: AppBox): void {
  const native = window.fetch;
  const nativeClick = HTMLAnchorElement.prototype.click;
  const screen = { Recorder: window.MediaRecorder, devices: navigator.mediaDevices };
  // The chat's first: it also swaps localStorage for one in memory, so the
  // mockup clears and fills that and never the visitor's own.
  installDemoBox(box);
  withChatRuns(box);
  const chat = taken();
  window.fetch = native;
  installMockBox("calm");
  const desk = taken();

  // The desktop closes the gaps of icons it does not know yet, and the ones that belong to one engine are
  // known only once the engine is: told of the icons first, it would send Store and OpenClaw to the end.
  let engineTold = () => {};
  const engineKnown = new Promise<void>((go) => { engineTold = () => setTimeout(go, 40); setTimeout(go, 1500); });

  const put = (name: string, value: unknown) => Object.defineProperty(window, name, { configurable: true, writable: true, value });
  put("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const here = url.origin === location.origin;
    if (here && settings) {
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      let body: Record<string, unknown> = {};
      if (typeof init?.body === "string") try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { /* not JSON */ }
      const raw = init?.body ?? null;
      const said = (await apps?.({ method, url, body, raw, signal: init?.signal })) ?? (await settings(method, url, body));
      if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (said && method === "GET" && url.pathname === "/setup-api/clawdle" && box.canvas) {
        const all = await said.json() as { canvases: unknown[] };
        const drawn = await (await chat.fetch(input, init)).json() as { canvases: object[] };
        return Response.json({ ...all, canvases: [...drawn.canvases.map((one) => ({ updatedAt: box.canvasSince, ...one })), ...all.canvases] });
      }
      if (said) return said;
    }
    if (here && CHAT.test(url.pathname)) return chat.fetch(input, init);
    if (here && url.pathname === "/setup-api/harness/active") engineTold();
    if (here && url.pathname === "/setup-api/preferences" && url.searchParams.has("all")) await engineKnown;
    const said = await desk.fetch(input, init);
    // Three facts both boxes hold: the scene's box is the one that is right.
    const more = !here ? undefined : {
      "/setup-api/preferences": { ui_language: locale },
      "/setup-api/harness/active": { active: box.harness, edition: box.harness },
      "/setup-api/users/me": { trial: box.trial },
    }[url.pathname];
    if (!more || (init?.method ?? "GET") !== "GET") return said;
    const was = await said.json() as { installed_apps?: string[]; installed_meta?: object };
    // The Store's skills are icons on the desktop too, beside the two apps that were built here.
    const skills = apps && url.pathname === "/setup-api/preferences" && box.harness !== "hermes" ? { installed_apps: [...was.installed_apps ?? [], ...ON_THE_BOX.installed_apps], installed_meta: { ...was.installed_meta, ...ON_THE_BOX.installed_meta } } : {};
    const all = { ...was, ...more, ...skills } as { installed_meta?: Record<string, { webappUrl?: string }> };
    // The two apps that were built here open on their own path, as they do on a box.
    const meta = apps && all.installed_meta ? { installed_meta: Object.fromEntries(Object.entries(all.installed_meta).map(([id, one]) => [id, one.webappUrl === "about:blank" ? { ...one, webappUrl: appAddress(id) } : one])) } : {};
    return Response.json({ ...all, ...meta });
  });
  const terminal = (url: string) => url.includes("terminal-ws") || url.includes(":3006");
  put("WebSocket", Object.assign(function DemoLine(url: string) { return String(url).includes("/novnc-ws") ? new ScreenLine(String(url)) : new (terminal(String(url)) ? desk : chat).Socket(url); }, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }));
  // The canvas the pretend assistant draws in the chat is the chat's; every other one is Clawdle's own.
  const chats = (url: string) => !!box.canvas && url.includes(`/setup-api/clawdle/${box.canvas.id}/`);
  const live = (url: string) => !!apps && !chats(url) && /\/setup-api\/(?:prime-radiant|clawdle)\//.test(url);
  put("EventSource", Object.assign(function DemoStream(url: string) { return apps && live(String(url)) ? new AppStream(String(url), apps) : new (chats(String(url)) ? chat : desk).Events(url); }, { CONNECTING: 0, OPEN: 1, CLOSED: 2 }));
  recordTheScreen(screen.Recorder, screen.devices);
  keepAddressesHere(locale === "bg", nativeClick);
}

/** The chat's pretend microphone stays the chat's; a video of the screen is a real one, made by this browser. */
function recordTheScreen(Real: typeof MediaRecorder | undefined, devices: MediaDevices | undefined): void {
  if (!Real || typeof devices?.getDisplayMedia !== "function") return;
  const Voice = window.MediaRecorder;
  const recorder = function (stream: MediaStream, options?: MediaRecorderOptions) { return stream.getVideoTracks?.().length ? new Real(stream, options) : new Voice(stream, options); };
  Object.defineProperty(window, "MediaRecorder", { configurable: true, writable: true, value: Object.assign(recorder, { isTypeSupported: (type: string) => Real.isTypeSupported(type) }) });
  const pretend = navigator.mediaDevices as MediaDevices | undefined;
  if (!pretend) return;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getDisplayMedia: (options?: DisplayMediaStreamOptions) => devices.getDisplayMedia(options),
      // Silence, but a real sound track, so a video with the microphone on is made too.
      getUserMedia: async (options?: MediaStreamConstraints) => { await pretend.getUserMedia(options); return new AudioContext().createMediaStreamDestination().stream; },
    },
  });
}

/** The Store's samples have no pictures of their own: a plain tile with the first letter, each in its own colour. */
function storePicture(value: string): string | undefined {
  const slug = /\/([a-z-]+)\.png$/.exec(value)?.[1];
  if (!slug || !/store/.test(value)) return undefined;
  const hue = [...slug].reduce((sum, c) => sum + c.charCodeAt(0) * 7, 0) % 360;
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="hsl(${hue} 58% 42%)"/><text x="32" y="43" font-family="system-ui" font-size="32" font-weight="700" fill="#fff" text-anchor="middle">${slug[0].toUpperCase()}</text></svg>`)}`;
}

/** Pictures, frames and links are asked for by the browser itself, past `fetch`. */
function keepAddressesHere(bg: boolean, nativeClick: () => void): void {
  // A picture on somebody else's server is not asked for: it fails here, and the page draws what it draws then.
  const appPicture = (value: string): string | undefined => /^https?:/.test(value) && new URL(value).origin !== location.origin ? "data:," : value.startsWith("/setup-api/pets/thumb") ? "/clawbox-crab.png" : APP_PICTURES[/^\/setup-api\/apps\/icon\/([\w-]+)/.exec(value)?.[1] ?? ""];
  const away = (value: string) => /^https?:/.test(value) && new URL(value).origin !== location.origin;
  const still = URL.createObjectURL(new Blob(["<!doctype html><meta charset=utf-8><body style='margin:0;height:100vh;display:grid;place-items:center;background:#1c2530;color:#dbe3ec;font:15px system-ui'>Demo: the page or video would show here."], { type: "text/html" }));
  const set = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name: string, value: string) {
    const address = String(value);
    const held = name === "src" && (this instanceof HTMLImageElement || this instanceof HTMLMediaElement) ? canvasPicture(address) ?? heldAddress(address) : undefined;
    if (held instanceof Promise) { void held.then((ready) => set.call(this, name, ready)); return; }
    if (held) { set.call(this, name, held); return; }
    set.call(this, name, name !== "src" ? value : this instanceof HTMLImageElement ? appPicture(address) ?? value : this instanceof HTMLIFrameElement ? (away(address) ? still : address.startsWith("/apps/clawbox-vault") ? "/holiday-demo/vault" : appPageAt(address, bg ? "bg" : "en") ?? value) : value);
  };
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  if (src?.set) Object.defineProperty(HTMLImageElement.prototype, "src", { ...src, set(this: HTMLImageElement, value: string) { const held = canvasPicture(String(value)) ?? heldAddress(String(value)); src.set?.call(this, typeof held === "string" ? held : appPicture(String(value)) ?? value); } });

  const opens = (what: string) => mockToast(bg ? `Демо: това отваря ${what} в нов раздел.` : `Demo: this opens ${what} in a new tab.`);
  const leaves = (link: HTMLAnchorElement) => {
    const { host, pathname, searchParams } = new URL(link.href);
    const name = link.download || (searchParams.get("path") ?? "").split("/").pop();
    if (link.download || pathname.startsWith("/setup-api/")) mockToast(bg ? `Демо: това изтегля ${name || "файла"}.` : `Demo: this downloads ${name || "the file"}.`);
    else opens(host === location.host ? pathname : host);
  };
  // What the page made itself (a picture just taken) really is downloaded.
  const here = (link: HTMLAnchorElement) => /^(?:blob|data|javascript):/.test(link.href);
  HTMLAnchorElement.prototype.click = function () { if (here(this)) nativeClick.call(this); else leaves(this); };
  window.open = (url) => { opens(String(url ?? (bg ? "страница" : "a page"))); return null; };
  document.addEventListener("click", (event) => {
    const link = (event.target as Element | null)?.closest?.("a[href]");
    if (!(link instanceof HTMLAnchorElement) || here(link)) return;
    event.preventDefault();
    leaves(link);
  }, true);
}
