"use client";

import { useCallback, useEffect, useState } from "react";

import { useT } from "@/lib/i18n";
import { Bar, Button, Buttons, Field, Note, Pad, Row, Section } from "./kit";
import { formatLimitBytes } from "@/lib/limit-bytes";

// Settings → System → Users: the owner's limits for every other user
// (src/lib/user-limits.ts) and how full each user's home folder is. The owner
// alone sees it — the route answers anyone else 403 and the card stays hidden.

// The route's shape, declared here rather than imported: a client component
// stays a fetch away from the server graph behind it.
type LimitName = "uploadMaxMb" | "homeQuotaMb" | "chatPerMinute" | "chatPerHour";
const LIMIT_NAMES: readonly LimitName[] = ["uploadMaxMb", "homeQuotaMb", "chatPerMinute", "chatPerHour"];
type Limits = Record<LimitName, number>;

interface UsageRow {
  username: string;
  usedBytes: number | null;
  truncated: boolean;
  quotaBytes: number | null;
}

interface LimitsStatus {
  limits: Limits;
  max: Limits;
  orgMode: boolean;
  users: UsageRow[];
}

function isLimits(v: unknown): v is Limits {
  return !!v && typeof v === "object" && LIMIT_NAMES.every((n) => typeof (v as Record<string, unknown>)[n] === "number");
}

// SHAPE-CHECKED, not cast: a body without the fields hides the card.
function isStatus(body: unknown): body is LimitsStatus {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return isLimits(b.limits) && isLimits(b.max) && typeof b.orgMode === "boolean" && Array.isArray(b.users);
}

const URL_ = "/setup-api/settings/user-limits";
const MB = 1024 * 1024;

const LABEL_KEYS: Record<LimitName, string> = {
  uploadMaxMb: "users.limits.uploadMax",
  homeQuotaMb: "users.limits.homeQuota",
  chatPerMinute: "users.limits.chatPerMinute",
  chatPerHour: "users.limits.chatPerHour",
};

export default function UserLimitsCard() {
  const { t } = useT();
  const [status, setStatus] = useState<LimitsStatus | null>(null);
  // What the owner typed, per field, before it is saved.
  const [draft, setDraft] = useState<Record<LimitName, string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ type: "saved" | "failed"; detail?: string } | null>(null);
  // The first read failed for a reason other than "not yours" (403/401):
  // said, with a retry, rather than hidden as if the owner could not see it.
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const accept = useCallback((body: LimitsStatus) => {
    setStatus(body);
    setDraft(Object.fromEntries(LIMIT_NAMES.map((n) => [n, String(body.limits[n])])) as Record<LimitName, string>);
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch(URL_, { cache: "no-store" });
        if (!alive) return;
        // Not the owner's session: nothing to draw, the card stays hidden —
        // a failure line from an earlier attempt included.
        if (r.status === 401 || r.status === 403) {
          setLoadFailed(false);
          return;
        }
        const body: unknown = r.ok ? await r.json().catch(() => null) : null;
        if (!alive) return;
        if (isStatus(body)) {
          setLoadFailed(false);
          accept(body);
        } else {
          setLoadFailed(true);
        }
      } catch {
        if (alive) setLoadFailed(true);
      }
    })();
    return () => { alive = false; };
  }, [accept, attempt]);

  if (loadFailed && !status) {
    return (
      <Section bare testId="user-limits" title={t("users.limits.title")}>
        <Note tone="warn" testId="user-limits-load-failed" action={<Button small onClick={() => setAttempt((n) => n + 1)} testId="user-limits-retry">{t("users.staffMcp.retry")}</Button>}>{t("users.limits.loadFailed")}</Note>
      </Section>
    );
  }
  if (!status || !draft) return null;

  const parsed = (name: LimitName): number | null => {
    const raw = draft[name].trim();
    if (!/^\d{1,9}$/.test(raw)) return null;
    const n = Number(raw);
    return n <= status.max[name] ? n : null;
  };
  const invalid = LIMIT_NAMES.filter((n) => parsed(n) === null);
  const changed = LIMIT_NAMES.some((n) => parsed(n) !== status.limits[n]);

  async function save() {
    if (!status || invalid.length > 0) return;
    setBusy(true);
    setNotice(null);
    try {
      // Only what the owner changed: a field they left alone keeps whatever
      // another window may have saved meanwhile.
      const patch = Object.fromEntries(LIMIT_NAMES.filter((n) => parsed(n) !== status.limits[n]).map((n) => [n, parsed(n)]));
      const r = await fetch(URL_, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const body: unknown = await r.json().catch(() => null);
      if (r.ok && isStatus(body)) {
        accept(body);
        setNotice({ type: "saved" });
      } else {
        const error = (body as { error?: unknown } | null)?.error;
        setNotice({ type: "failed", detail: typeof error === "string" ? error : undefined });
      }
    } catch {
      setNotice({ type: "failed" });
    } finally {
      setBusy(false);
    }
  }

  // A value as a person reads it beside its field: "100 MB", "10 GB", "no limit".
  const shown = (name: LimitName): string => {
    const n = parsed(name);
    if (n === null) return t("users.limits.invalid", { max: status.max[name] });
    if (n === 0) return t("users.limits.unlimited");
    return name === "uploadMaxMb" || name === "homeQuotaMb" ? formatLimitBytes(n * MB) : "";
  };

  const usage = (row: UsageRow): string => {
    if (row.usedBytes === null) return t("users.limits.usageUnknown");
    const used = row.truncated ? t("users.limits.atLeast", { size: formatLimitBytes(row.usedBytes) }) : formatLimitBytes(row.usedBytes);
    return row.quotaBytes === null ? t("users.limits.usageNoQuota", { used }) : t("users.limits.usage", { used, quota: formatLimitBytes(row.quotaBytes) });
  };

  return (
    <Section testId="user-limits" title={t("users.limits.title")} about={t("users.limits.hint")}>
      <form className="set-rows" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {LIMIT_NAMES.map((name) => {
          const bad = parsed(name) === null;
          return (
            <Row key={name} label={<label htmlFor={`user-limits-${name}`}>{t(LABEL_KEYS[name])}</label>} help={bad ? <span style={{ color: "var(--k-bad)" }}>{shown(name)}</span> : shown(name) || undefined}>
              <span className="set-number">
                <Field id={`user-limits-${name}`} type="text" inputMode="numeric" value={draft[name]} aria-invalid={bad} disabled={busy} testId={`user-limits-${name}`} onChange={(e) => { setDraft({ ...draft, [name]: e.target.value }); setNotice(null); }} />
              </span>
            </Row>
          );
        })}
        <Pad>
          {!status.orgMode && <p className="k-small">{t("users.limits.quotaOrgOnly")}</p>}
          <Buttons><Button type="submit" busy={busy} disabled={!changed || invalid.length > 0} testId="user-limits-save">{t(busy ? "users.resetting" : "users.limits.save")}</Button></Buttons>
          {notice?.type === "saved" && <Note tone="good" testId="user-limits-saved">{t("users.limits.saved")}</Note>}
          {notice?.type === "failed" && <Note tone="bad" testId="user-limits-failed">{t("users.limits.failed")}{notice.detail ? ` ${notice.detail}` : ""}</Note>}
        </Pad>
      </form>
      <Pad testId="user-limits-usage">
        <h4 className="k-row-label">{t("users.limits.usageTitle")}</h4>
        {status.users.length === 0 && <p className="k-small">{t("users.limits.noUsers")}</p>}
        {status.users.map((row) => {
          const fraction = row.usedBytes !== null && row.quotaBytes ? Math.min(1, row.usedBytes / row.quotaBytes) : null;
          return (
            <div key={row.username} className="set-meter" data-testid={`user-limits-usage-${row.username}`}>
              <p><span>{row.username}</span><span>{usage(row)}</span></p>
              {fraction !== null && <Bar percent={Math.max(2, Math.round(fraction * 100))} tone={fraction >= 0.9 ? "warn" : undefined} />}
            </div>
          );
        })}
      </Pad>
    </Section>
  );
}
