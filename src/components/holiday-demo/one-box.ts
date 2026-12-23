"use client";

import pantry from "../../../scripts/desktop-mockups/icons/pantry-list.png";
import plant from "../../../scripts/desktop-mockups/icons/plant-watch.png";
import { installDemoBox, type DemoBox } from "@/lib/chat-demo/backend";
import { installMockBox, mockToast } from "@/components/desk-mockup/mock-box";
import { DrawingLine, type appsBox } from "@/lib/holiday-demo/apps-box";
import type { settingsBox } from "@/lib/holiday-demo/settings-box";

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

export function installOneBox(box: DemoBox, locale: string, settings?: ReturnType<typeof settingsBox>, apps?: ReturnType<typeof appsBox>): void {
  const native = window.fetch;
  // The chat's first: it also swaps localStorage for one in memory, so the
  // mockup clears and fills that and never the visitor's own.
  installDemoBox(box);
  const chat = taken();
  window.fetch = native;
  installMockBox("calm");
  const desk = taken();

  const put = (name: string, value: unknown) => Object.defineProperty(window, name, { configurable: true, writable: true, value });
  put("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const here = url.origin === location.origin;
    if (here && settings) {
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      let body: Record<string, unknown> = {};
      if (typeof init?.body === "string") try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { /* not JSON */ }
      const said = (await settings(method, url, body)) ?? (await apps?.(method, url, body));
      if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (said) return said;
    }
    if (here && CHAT.test(url.pathname)) return chat.fetch(input, init);
    const said = await desk.fetch(input, init);
    // Three facts both boxes hold: the scene's box is the one that is right.
    const more = !here ? undefined : {
      "/setup-api/preferences": { ui_language: locale },
      "/setup-api/harness/active": { active: box.harness, edition: box.harness },
      "/setup-api/users/me": { trial: box.trial },
    }[url.pathname];
    return more && (init?.method ?? "GET") === "GET" ? Response.json({ ...await said.json() as object, ...more }) : said;
  });
  const terminal = (url: string) => url.includes("terminal-ws") || url.includes(":3006");
  put("WebSocket", Object.assign(function DemoLine(url: string) { return new (terminal(String(url)) ? desk : chat).Socket(url); }, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }));
  put("EventSource", Object.assign(function DemoStream(url: string) { if (apps && String(url).includes("/setup-api/clawdle/")) return new DrawingLine(url); return new (String(url).includes("/setup-api/clawdle/") ? chat : desk).Events(url); }, { CONNECTING: 0, OPEN: 1, CLOSED: 2 }));
  keepAddressesHere();
}

/** The Store's samples have no pictures of their own: a plain tile with the first letter, each in its own colour. */
function storePicture(value: string): string | undefined {
  const slug = /\/([a-z-]+)\.png$/.exec(value)?.[1];
  if (!slug || !/store/.test(value)) return undefined;
  const hue = [...slug].reduce((sum, c) => sum + c.charCodeAt(0) * 7, 0) % 360;
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="hsl(${hue} 58% 42%)"/><text x="32" y="43" font-family="system-ui" font-size="32" font-weight="700" fill="#fff" text-anchor="middle">${slug[0].toUpperCase()}</text></svg>`)}`;
}

/** Pictures, frames and links are asked for by the browser itself, past `fetch`. */
function keepAddressesHere(): void {
  const appPicture = (value: string) => value.startsWith("/setup-api/pets/thumb") ? "/clawbox-crab.png" : APP_PICTURES[/^\/setup-api\/apps\/icon\/([\w-]+)/.exec(value)?.[1] ?? ""] ?? storePicture(value);
  const away = (value: string) => /^https?:/.test(value) && new URL(value).origin !== location.origin;
  const still = URL.createObjectURL(new Blob(["<!doctype html><meta charset=utf-8><body style='margin:0;height:100vh;display:grid;place-items:center;background:#1c2530;color:#dbe3ec;font:15px system-ui'>Demo: the page or video would show here."], { type: "text/html" }));
  const set = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name: string, value: string) {
    const address = String(value);
    set.call(this, name, name !== "src" ? value : this instanceof HTMLImageElement ? appPicture(address) ?? value : this instanceof HTMLIFrameElement && away(address) ? still : this instanceof HTMLIFrameElement && address.startsWith("/apps/clawbox-vault") ? "/holiday-demo/vault" : value);
  };
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  if (src?.set) Object.defineProperty(HTMLImageElement.prototype, "src", { ...src, set(this: HTMLImageElement, value: string) { src.set?.call(this, appPicture(String(value)) ?? value); } });

  document.addEventListener("click", (event) => {
    const link = (event.target as Element | null)?.closest?.("a[href]");
    if (!(link instanceof HTMLAnchorElement) || /^(?:blob|data|javascript):/.test(link.href)) return;
    event.preventDefault();
    const { host, pathname } = new URL(link.href);
    const name = link.download || decodeURIComponent(new URL(link.href).searchParams.get("path") ?? "").split("/").pop();
    mockToast(link.download || pathname.startsWith("/setup-api/") ? `Demo: this downloads ${name || "the file"}.` : `Demo: this opens ${host === location.host ? pathname : host} in a new tab.`);
  }, true);
}
