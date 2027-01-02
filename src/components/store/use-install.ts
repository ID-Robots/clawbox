"use client";

import { useCallback, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { announceSkillChange } from "@/lib/skill-change-message";
import { CLAWBOX_APP_SOURCE } from "@/lib/store-categories";
import { saidBy } from "@/lib/failure-words";
import type { InstallProgress, PublisherMatch, StoreApp } from "./model";

/** Putting an app on the box: the question first, then how it goes, kept per app. */
export function useInstall(installedAppIds: string[], onInstall: (app: StoreApp) => void) {
  const { t } = useT();
  const tr = useTr();
  const [asked, setAsked] = useState<StoreApp | null>(null);
  const [installProgress, setInstallProgress] = useState<Record<string, InstallProgress>>({});

  // A plugin left switched off keeps its instruction until it is really gone:
  // the desktop drops it from installedAppIds only once the uninstall
  // succeeded, so a cancelled or failed one leaves it shown.
  const [knownInstalled, setKnownInstalled] = useState(installedAppIds);
  if (knownInstalled !== installedAppIds) {
    setKnownInstalled(installedAppIds);
    const gone = knownInstalled.filter((id) => !installedAppIds.includes(id) && installProgress[id]?.status === "disabled");
    if (gone.length) setInstallProgress(prev => { const n = { ...prev }; for (const id of gone) delete n[id]; return n; });
  }

  const clearProgress = useCallback((appId: string) => {
    setInstallProgress(prev => { const n = { ...prev }; delete n[appId]; return n; });
  }, []);

  // The latest install attempt per app: an earlier attempt's timer must not
  // clear what a retry shows (installing, or a plugin left switched off).
  const attemptsRef = useRef(new Map<string, number>());

  // `ref` is the `@owner/slug` a publisher pick posts back; a first attempt
  // sends the bare slug and lets the route resolve the publisher. `keptData`
  // is the owner's answer about an uninstalled copy the box still keeps.
  const handleInstall = useCallback(async (app: StoreApp, ref?: string, keptData?: "restore" | "fresh") => {
    setAsked(null);
    const attempt = (attemptsRef.current.get(app.id) ?? 0) + 1;
    attemptsRef.current.set(app.id, attempt);
    const clearLater = (ms: number) => setTimeout(() => { if (attemptsRef.current.get(app.id) === attempt) clearProgress(app.id); }, ms);
    setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "installing" } }));
    try {
      const res = await fetch("/setup-api/apps/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // A ClawBox app is downloaded and unpacked as a project, not installed
        // through ClawHub (src/lib/store-install.ts); the route reads its
        // package and checksum from the Store itself.
        // A plugin installs by its package (`openclaw plugins install <ref>`).
        body: JSON.stringify(app.source === CLAWBOX_APP_SOURCE ? { appId: app.id, source: CLAWBOX_APP_SOURCE, ...(keptData ? { keptData } : {}) }
          : app.plugin ? { appId: app.id, kind: "plugin", ref: app.ref }
          : { appId: ref ?? app.id }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.ok === false || (data?.clawhub && !data.clawhub.success)) {
        // A 409 "ambiguous" is not a failure to retry: ClawHub lists several
        // publishers for this slug and the choice is the owner's. The picker
        // stays up until they pick or dismiss — no auto-clear timer.
        const matches = Array.isArray(data?.matches)
          ? (data.matches as PublisherMatch[]).filter(m => m && typeof m.ownerHandle === "string" && typeof m.ref === "string")
          : [];
        if (data?.code === "ambiguous" && matches.length > 0) {
          setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "ambiguous", matches } }));
          return;
        }
        // Uninstalled here less than 30 days ago: its data comes back or not, as the owner says.
        if (data?.code === "kept_data" && typeof data.keptUntil === "number") {
          setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "kept", keptUntil: data.keptUntil } }));
          return;
        }
        const rateLimited = data?.code === "rate_limited" || !!data?.clawhub?.rateLimited;
        // Absent on an older server: assume retryable, which keeps the old
        // behaviour of always offering Retry.
        const retryable = typeof data?.retryable === "boolean" ? data.retryable
          : typeof data?.clawhub?.retryable === "boolean" ? data.clawhub.retryable
          : true;
        const errMsg = rateLimited
          ? t("store.rateLimited")
          : (data?.clawhub?.error || data?.error || t("store.installFailed"));
        setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "error", message: errMsg, rateLimited, retryable } }));
        // A refusal stays until it is closed or tried again: its reason can be long.
        return;
      }
      if (app.source === CLAWBOX_APP_SOURCE) {
        // The files are in the owner's projects either way; only a registered
        // app is on the desktop. One that is not (its server would not start)
        // is not reported as installed — Install again retries the
        // registration over the files already there.
        if (data?.registered === false) {
          setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "error", message: typeof data?.detail === "string" && data.detail ? data.detail : t("store.installFailed"), retryable: true } }));
          return;
        }
        setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "success" } }));
        onInstall(typeof data?.webappUrl === "string" ? { ...app, webappUrl: data.webappUrl, launch: data.launch === "window" ? "window" : undefined } : app);
        clearLater(2000);
        return;
      }
      // A plugin OpenClaw left switched off is on the desktop, but not
      // "Installed": the answer says how to turn it on, and it stays up.
      if (app.plugin && data?.enabled === false) {
        setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "disabled", message: typeof data?.detail === "string" && data.detail ? data.detail : tr("store.pluginOff", "Installed, but switched off.") } }));
        onInstall(app);
        return;
      }
      setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "success" } }));
      onInstall(app);
      // Notify chat to refresh agent skills
      // The store installs OpenClaw skills; it is registered on no other
      // harness (`store` is OpenClaw-only), so the kind is not in doubt. A
      // plugin is not a skill the agent could confirm it has.
      if (!app.plugin) announceSkillChange({ action: 'install', name: app.name, id: app.id, kind: 'skill' });
      clearLater(2000);
    } catch (err) {
      const msg = saidBy(err, t("store.installFailed"));
      setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "error", message: msg } }));
    }
  }, [clearProgress, onInstall, t, tr]);

  return { asked, ask: setAsked, dismiss: useCallback(() => setAsked(null), []), progress: installProgress, install: handleInstall, clear: clearProgress };
}
export type Install = ReturnType<typeof useInstall>;
