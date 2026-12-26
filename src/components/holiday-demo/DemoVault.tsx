"use client";

import { useEffect, useLayoutEffect } from "react";
import "./vault-classic.css";

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const json = (body: unknown, status = 200) => Response.json(body, { status });

/** A vault with nobody's passwords in it. It answers inside the page and forgets everything on a reload. */
function pretendVault() {
  let entries = [
    { name: "garden-forum", login: "you@example.com", url: "https://garden.example.com", updated: at(3), note: "", has2fa: false, extraLines: 0 },
    { name: "library", login: "reader-118", url: "https://library.example.com", updated: at(21), note: "The card is in the blue folder.", has2fa: false, extraLines: 0 },
    { name: "weather-station", login: "you", url: "https://weather.example.com", updated: at(64), note: "", has2fa: true, extraLines: 0 },
  ];
  let revision = 1;
  let extension: { origin: string; pairedAt: string; locked: boolean } | null = { origin: "chrome-extension://sample", pairedAt: at(30), locked: false };
  return async (path: string, method: string, query: URLSearchParams, body: Record<string, unknown>): Promise<Response> => {
    switch (path) {
      case "status": return json({ pinSet: true, cards: false, store: { ready: true }, entriesRevision: revision });
      case "unlock": case "setup": case "pin": return json({ token: "demo" });
      case "info": return json({ version: "demo", extensionDir: "~/clawbox-vault/extension", storeDir: "~/.password-store", serviceUrl: "http://127.0.0.1", cards: false });
      case "entries": {
        if (method === "POST") {
          const name = String(body.name ?? "").trim();
          if (!name) return json({ error: "Give the entry a name." }, 400);
          entries = [{ name, login: String(body.login ?? ""), url: String(body.url ?? ""), updated: at(0), note: String(body.note ?? ""), has2fa: false, extraLines: 0 }, ...entries.filter((one) => one.name !== name && one.name !== body.original)];
          revision += 1;
          return json({ name });
        }
        const want = (query.get("q") ?? "").toLowerCase();
        return json({ entries: entries.filter((one) => `${one.name} ${one.login} ${one.url}`.toLowerCase().includes(want)) });
      }
      case "entry": {
        if (method === "DELETE") { entries = entries.filter((one) => one.name !== query.get("name")); revision += 1; return json({ ok: true }); }
        const one = entries.find((entry) => entry.name === query.get("name"));
        return one ? json(one) : json({ error: "No such entry" }, 404);
      }
      case "reveal": return json({ password: "a-sample-password" });
      case "pairing": if (method === "DELETE") extension = null; if (method === "POST") return json({ code: "123456", expiresAt: new Date(Date.now() + 120_000).toISOString() }); return json({ extension, pending: null, connected: true, auto: true });
      case "extension-lock": if (extension) extension = { ...extension, locked: body.locked === true }; return json({ ok: true });
      case "audit": return json({ records: [{ ts: at(0.1), actor: "agent", action: "fill", name: "library", host: "library.example.com", status: "ok" }, { ts: at(1), actor: "owner", action: "entry_saved", name: "garden-forum", status: "ok" }] });
      default: return json({ ok: true });
    }
  };
}

let begun = false;
export default function DemoVault() {
  useEffect(() => {
    if (begun) return;
    begun = true;
    const vault = pretendVault();
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      const path = /\/api\/ui\/(.+)$/.exec(url.pathname)?.[1] ?? "";
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>; } catch { /* no body */ }
      return vault(path, init?.method ?? "GET", url.searchParams, body);
    }) as typeof fetch;
    const hint = document.createElement("p");
    hint.className = "muted small";
    hint.textContent = "Demo: any six characters open it.";
    document.querySelector(".gate-card")?.append(hint);
    void import("../../../vault/src/ui/app");
  }, []);
  // The desktop around this page says how it is dressed, now and whenever the bar changes it. Today's Vault keeps its own colours.
  useLayoutEffect(() => {
    const desk = window.parent.document.documentElement;
    const own = document.documentElement;
    const dress = () => {
      if (desk.dataset.deskColours === "classic") own.dataset.vaultLook = "classic";
      else delete own.dataset.vaultLook;
      own.dataset.vaultTheme = desk.dataset.deskTheme === "light" ? "light" : "dark";
    };
    dress();
    const watch = new MutationObserver(dress);
    watch.observe(desk, { attributes: true, attributeFilter: ["data-desk-colours", "data-desk-theme"] });
    return () => watch.disconnect();
  }, []);
  return null;
}
