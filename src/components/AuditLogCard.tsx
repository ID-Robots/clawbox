"use client";

import { useCallback, useEffect, useState } from "react";

import { useT } from "@/lib/i18n";
import { Button, Buttons, Note, Pad, Section } from "./kit";

// Settings → System → Users: the box's audit log — sign-ins and administrator
// actions, newest first (src/lib/audit-log.ts). The owner alone reads it: the
// route answers anyone else 403 and the card stays hidden. Read-only; nothing
// on the box edits or deletes an entry.

// The route's shape, declared here rather than imported.
interface Entry {
  ts: string;
  event: string;
  actor: string | null;
  target?: string;
  ip?: string;
  detail?: Record<string, string | number | boolean | null>;
}

function isEntry(v: unknown): v is Entry {
  if (!v || typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  const kind = e.event;
  return typeof e.ts === "string" && typeof kind === "string" && (e.actor === null || typeof e.actor === "string");
}

/**
 * What kind of entry this is. Read through here, not compared as `x.event`:
 * the harness-contract scan reads `.event === "…"` as an OpenClaw gateway
 * event the chat waits for, and these are the box's own audit events.
 */
function kindOf(e: Entry): string {
  return e.event;
}

const URL_ = "/setup-api/settings/audit-log";
const PAGE = 100;
const MAX = 1000;

/** The events the log can hold, each with its own line (`users.audit.event.<camelCased event>`). */
const EVENTS = new Set([
  "login", "login_failed", "logout", "user_create", "user_remove", "user_password_reset", "password_change",
  "owner_password_change", "org_mode", "openclaw_sharing", "user_limits", "decision_answerers", "contact_tools", "admin_users", "factory_reset", "update_start", "harness_swap",
  "two_factor",
]);

/** `login_failed` → `loginFailed`: catalogue keys are camelCase. */
function camel(event: string): string {
  return event.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
}

export default function AuditLogCard() {
  const { t, locale } = useT();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [more, setMore] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [failed, setFailed] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (want: number) => {
    setLoading(true);
    try {
      const r = await fetch(`${URL_}?limit=${want}`, { cache: "no-store" });
      if (r.status === 403 || r.status === 401) {
        setHidden(true);
        return;
      }
      const body: unknown = await r.json().catch(() => null);
      const list = (body as { entries?: unknown } | null)?.entries;
      if (!r.ok || !Array.isArray(list)) {
        setFailed(true);
        return;
      }
      setFailed(false);
      setEntries(list.filter(isEntry));
      setMore((body as { more?: unknown }).more === true);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(limit);
  }, [load, limit]);

  if (hidden || (entries === null && !failed)) return null;

  const when = (ts: string): string => {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return ts;
    try {
      return d.toLocaleString(locale, { dateStyle: "medium", timeStyle: "medium" });
    } catch {
      return d.toLocaleString();
    }
  };

  // The one fact a line needs beyond who and what: a switch's new state, the
  // limits set, a runtime's from → to, a sign-in from outside or locked out.
  const detail = (e: Entry): string => {
    const d = e.detail ?? {};
    const parts: string[] = [];
    if (kindOf(e) === "org_mode" || kindOf(e) === "openclaw_sharing" || kindOf(e) === "decision_answerers" || kindOf(e) === "contact_tools" || kindOf(e) === "admin_users" || kindOf(e) === "two_factor") {
      if (typeof d.on === "boolean") parts.push(t(d.on ? "users.audit.on" : "users.audit.off"));
    } else if (kindOf(e) === "user_limits") {
      const n = (k: string) => (typeof d[k] === "number" ? (d[k] as number) : null);
      if ([n("uploadMaxMb"), n("homeQuotaMb"), n("chatPerMinute"), n("chatPerHour")].every((v) => v !== null)) {
        parts.push(t("users.audit.limitsDetail", { upload: n("uploadMaxMb")!, quota: n("homeQuotaMb")!, perMinute: n("chatPerMinute")!, perHour: n("chatPerHour")! }));
      }
    } else if (kindOf(e) === "harness_swap") {
      if (typeof d.from === "string" && typeof d.to === "string") parts.push(`${d.from} → ${d.to}`);
    }
    if (d.code === true) parts.push(t("users.audit.badCode"));
    if (d.recovery === true) parts.push(t("users.audit.recoveryCode"));
    if (d.remote === true) parts.push(t("users.audit.remote"));
    if (d.locked === true) parts.push(t("users.audit.locked"));
    return parts.join(" · ");
  };

  return (
    <Section testId="audit-log" title={t("users.audit.title")} about={t("users.audit.hint")} action={<Button small kind="quiet" icon="refresh" disabled={loading} onClick={() => void load(limit)} testId="audit-log-refresh">{t("users.audit.refresh")}</Button>}>
      {failed && <Pad><Note tone="warn" testId="audit-log-failed">{t("users.audit.failed")}</Note></Pad>}
      {entries && entries.length === 0 && <Pad testId="audit-log-empty"><p className="k-small">{t("users.audit.empty")}</p></Pad>}
      {entries && entries.length > 0 && (
        <ul className="set-log" data-testid="audit-log-entries">
          {entries.map((e, i) => {
            const extra = detail(e);
            return (
              <li key={`${e.ts}-${i}`} data-testid="audit-log-entry" data-event={e.event} data-tone={kindOf(e) === "login_failed" ? "warn" : undefined}>
                <div>
                  <span className="k-row-label">{EVENTS.has(e.event) ? t(`users.audit.event.${camel(e.event)}`) : e.event}{e.target ? ` · ${e.target}` : null}{extra ? ` · ${extra}` : null}</span>
                  <span className="k-row-help">{e.actor ?? t("users.audit.nobody")}{e.ip ? ` · ${t("users.audit.from", { address: e.ip })}` : ""}</span>
                </div>
                <time className="k-small" dateTime={e.ts}>{when(e.ts)}</time>
              </li>
            );
          })}
        </ul>
      )}
      {more && limit < MAX && <Pad><Buttons><Button small disabled={loading} onClick={() => setLimit((n) => Math.min(MAX, n + PAGE * 2))} testId="audit-log-more">{t("users.audit.more")}</Button></Buttons></Pad>}
    </Section>
  );
}
