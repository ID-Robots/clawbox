"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import * as kv from "@/lib/client-kv";
import { clawhubSkillUrl } from "@/lib/clawhub-url";
import { announceSkillChange } from "@/lib/skill-change-message";
import type { StoreApp } from "./model";

export interface AppSetting {
  key: string;
  label: string;
  type: "text" | "url" | "password" | "toggle" | "select";
  placeholder?: string;
  options?: string[];
}

export interface SkillInfo {
  name: string;
  description: string;
  emoji: string | null;
  eligible: boolean;
  primaryEnv: string | null;
  requiredEnv: string[];
  requiredBins: string[];
  requiredConfig: string[];
  /** From openclaw.json via skill-info; absent (older server) means enabled. */
  enabled?: boolean;
}

// Hand-crafted overrides for skills that need special treatment. Only fields
// the skill's config writer actually persists belong here — a "webhook_enabled"
// toggle used to sit alongside these, stored to KV and dropped by the writer,
// so it claimed a setting the skill never saw. HA's inbound webhooks are
// configured on the Home Assistant side; the note under the form says so.
const CUSTOM_SETTINGS: Record<string, AppSetting[]> = {
  "home-assistant": [
    { key: "ha_url", label: "Home Assistant URL", type: "url", placeholder: "http://homeassistant.local:8123" },
    { key: "ha_token", label: "Long-Lived Access Token", type: "password", placeholder: "Enter HA access token" },
  ],
};

function envToLabel(envVar: string): string {
  return envVar
    .replace(/_/g, " ")
    .replace(/\b(api|url|key|token|secret|id)\b/gi, (m) => m.toUpperCase())
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function envToInputType(envVar: string): "password" | "url" | "text" {
  const lower = envVar.toLowerCase();
  if (lower.includes("token") || lower.includes("secret") || lower.includes("key") || lower.includes("password")) return "password";
  if (lower.includes("url") || lower.includes("endpoint") || lower.includes("host")) return "url";
  return "text";
}

function buildSettings(appId: string, skillInfo: SkillInfo | null): AppSetting[] {
  if (CUSTOM_SETTINGS[appId]) return CUSTOM_SETTINGS[appId];
  if (!skillInfo || skillInfo.requiredEnv.length === 0) return [];

  const settings: AppSetting[] = [];
  const envVars = [...skillInfo.requiredEnv];
  if (skillInfo.primaryEnv) {
    const idx = envVars.indexOf(skillInfo.primaryEnv);
    if (idx > 0) { envVars.splice(idx, 1); envVars.unshift(skillInfo.primaryEnv); }
  }

  for (const env of envVars) {
    settings.push({
      key: env.toLowerCase(),
      label: envToLabel(env),
      type: envToInputType(env),
      placeholder: `Enter ${envToLabel(env)}`,
    });
  }

  return settings;
}

/** One installed app: is it still there, is it on, what it asks to be told, and whether what was typed reached it. */
export function useInstalledApp(appId: string, storeApp: StoreApp) {
  const SETTINGS_KEY = `clawbox-app-settings-${appId}`;
  const [settings, setSettingsState] = useState<Record<string, string | boolean>>({});
  // Mirror + its ONLY writer. The raw setter is renamed out of reach so the ref
  // cannot be left behind by a writer that forgets to advance it — an invisible
  // lost write, and one the purity rule cannot see, since it reports side
  // effects INSIDE an updater rather than a missing ref advance outside one.
  const settingsRef = useRef(settings);
  const applySettings = useCallback((next: Record<string, string | boolean>) => {
    settingsRef.current = next;
    setSettingsState(next);
  }, []);
  const [saving, setSaving] = useState(false);
  // "connected" = backend actually wrote the skill's config (the button then
  // says "Saved to skill config" — that is a file write, never a probed
  // connection); "saved" = values stored but the skill has no on-device config
  // writer yet (so it can't use them). Distinguishing the two keeps us from
  // claiming a wiring that never happened.
  const [saveResult, setSaveResult] = useState<"idle" | "connected" | "saved" | "error">("idle");
  const [skillInfo, setSkillInfo] = useState<SkillInfo | null>(null);
  const [loadingSkill, setLoadingSkill] = useState(true);
  const [skillError, setSkillError] = useState(false);
  // A skill-info 404: the preference entry survived but the skill is gone from
  // the box (removed out-of-band). Distinct from skillError — this window used
  // to show both as a healthy "works out of the box".
  const [skillMissing, setSkillMissing] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [toggling, setToggling] = useState(false);

  // Who publishes this skill. The recorded `developer` is a display label that
  // is sometimes another publisher's name entirely, so the store detail is
  // always asked — it carries `ownerHandle`, the publisher ClawHub itself
  // names. `null` here is the store's explicit "ClawHub could not name one":
  // the developer guess must not resurrect the dead link the server removed.
  // An unanswered lookup (or an old server with no ownerHandle field) leaves
  // it undefined and the link falls back through `developer`.
  const [resolvedDeveloper, setResolvedDeveloper] = useState<string | undefined>(storeApp.developer);
  const [resolvedOwner, setResolvedOwner] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    setResolvedDeveloper(storeApp.developer);
    setResolvedOwner(undefined);
    const controller = new AbortController();
    fetch(`/setup-api/apps/store?slug=${encodeURIComponent(appId)}`, { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && typeof data === "object" && "ownerHandle" in data) {
          setResolvedOwner(typeof data.ownerHandle === "string" && data.ownerHandle ? data.ownerHandle : null);
        }
        if (typeof data?.developer === "string") setResolvedDeveloper((prev) => prev ?? data.developer);
      })
      .catch(() => { /* offline, or a skill the store does not list — the link falls back. */ });
    return () => controller.abort();
  }, [appId, storeApp.developer]);

  useEffect(() => {
    // A Store plugin is OpenClaw's, not a skill: there is no skill to ask about.
    if (storeApp.plugin) { setLoadingSkill(false); return; }
    fetch(`/setup-api/apps/skill-info?appId=${encodeURIComponent(appId)}`)
      .then(async (r) => {
        const data = await r.json().catch(() => null);
        if (r.ok && data) {
          setSkillInfo(data as SkillInfo);
          // `enabled` is read back from openclaw.json; a server that predates
          // the field omits it, and an absent field means enabled.
          if ((data as SkillInfo).enabled === false) setEnabled(false);
          return;
        }
        // 404 `not_installed` (and the bare 404 an older server sends) is a
        // skill that is gone from the box. Anything else — the 503
        // `skills_unavailable`, the Hermes guard — is the skill CLI failing,
        // which is what the red error panel was written for.
        const code = (data as { code?: string } | null)?.code;
        if (r.status === 404 && (!code || code === "not_installed")) setSkillMissing(true);
        else setSkillError(true);
      })
      .catch((err) => { console.warn("[settings] Failed to load skill info:", err); setSkillError(true); })
      .finally(() => setLoadingSkill(false));
  }, [appId, storeApp.plugin]);

  useEffect(() => {
    kv.init().then(() => {
      const stored = kv.getJSON<Record<string, string | boolean>>(SETTINGS_KEY);
      if (stored) applySettings(stored);
    });
  }, [SETTINGS_KEY, applySettings]);

  const appSettings = buildSettings(appId, skillInfo);
  // The publisher namespace is what makes a ClawHub URL real; when the store
  // explicitly answered ownerHandle: null the developer guess is skipped, and
  // the store's own page is the honest fallback — labelled as the store page,
  // not as ClawHub.
  const hubUrl = clawhubSkillUrl(appId, resolvedOwner || undefined)
    || (resolvedOwner === null ? undefined : clawhubSkillUrl(appId, resolvedDeveloper))
    || storeApp.url;
  const hubIsClawhub = !!hubUrl && hubUrl.startsWith("https://clawhub.ai/");

  // Persisted OUTSIDE the updater. A React state updater is a pure function of
  // the previous state and React may run it twice, so `kv.setJSON` was called
  // once per render attempt rather than once per edit. The ref is advanced
  // before every write — including the load above — so the next edit still
  // builds on the newest settings without the callback taking a dependency on
  // them. See src/tests/unit/state-updater-purity.test.ts.
  const updateSetting = useCallback((key: string, value: string | boolean) => {
    const next = { ...settingsRef.current, [key]: value };
    applySettings(next);
    kv.setJSON(SETTINGS_KEY, next);
    setSaveResult("idle");
  }, [SETTINGS_KEY, applySettings]);

  const [toggleError, setToggleError] = useState(false);

  const handleToggleEnabled = useCallback(async () => {
    const newEnabled = !enabled;
    setToggling(true);
    setToggleError(false);
    try {
      const res = await fetch("/setup-api/apps/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId, settings: { _setEnabled: newEnabled } }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // No local record: skill-info reads the value back from openclaw.json,
      // which the write above just changed — a KV mirror only ever disagreed.
      setEnabled(newEnabled);
      // `kind` left at its default: this toggle writes openclaw.json's skill
      // enable flag, so it is only ever reached for a skill.
      announceSkillChange({ action: newEnabled ? 'enable' : 'disable', id: appId });
    } catch (err) {
      console.warn("[settings] Failed to toggle skill:", err);
      setToggleError(true);
    }
    setToggling(false);
  }, [appId, enabled]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setSaveResult("idle");
    try {
      const preferencesRes = await fetch("/setup-api/preferences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [`app_${appId}_settings`]: settings }),
      });
      if (!preferencesRes.ok) throw new Error(`preferences HTTP ${preferencesRes.status}`);
      const res = await fetch("/setup-api/apps/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId, settings }),
      });
      if (!res.ok) throw new Error(`skill settings HTTP ${res.status}`);
      // Only claim "Connected" when the backend actually wrote the skill's
      // config (configWritten). Otherwise the values are stored but the skill
      // can't read them yet — don't imply it's wired up.
      const data = res.ok ? await res.json().catch(() => null) : null;
      setSaveResult(data?.configWritten ? "connected" : "saved");
      setTimeout(() => setSaveResult("idle"), 4000);
    } catch (err) {
      console.warn("[settings] Failed to save skill settings:", err);
      setSaveResult("error");
      setTimeout(() => setSaveResult("idle"), 4000);
    }
    setSaving(false);
  }, [appId, settings]);

  return {
    skillInfo, loading: loadingSkill, failed: skillError, missing: skillMissing, enabled, toggling, toggleError, toggle: handleToggleEnabled,
    fields: appSettings, values: settings, setValue: updateSetting, save: handleSave, saving, saveResult, hubUrl, hubIsClawhub,
  };
}
export type InstalledApp = ReturnType<typeof useInstalledApp>;
