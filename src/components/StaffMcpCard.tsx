"use client";

// Settings → System → Users: the MCP servers members of staff may use on an
// organisation box, each with that person's own credential (TASK-2377,
// src/lib/staff-mcp.ts) — or, for a tool on this box that takes none (a
// document writer), with none; to every member of staff or to those named,
// optionally with the tools that create or edit (TASK-2516). Owner only — the route refuses anyone else, and the
// Users tab is drawn for the owner alone. A credential is write-only here:
// the route answers it masked (`••••abcd`), never in clear.

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Buttons, Check, Choices, Field, Note, Pad, Row, SecretField, Section, Switch } from "./kit";

interface ServerRow {
  name: string;
  transport: string | null;
  usable: boolean;
  reason?: string;
  granted: boolean;
  header: string;
  needsCredential?: boolean;
  writeTools?: boolean;
  members?: string[] | null;
}

/** One grant as the owner edits it, and as it is posted. */
interface Grant {
  header: string;
  needsCredential: boolean;
  writeTools: boolean;
  /** `null`: every member of staff. */
  members: string[] | null;
}

function grantOf(server: ServerRow): Grant {
  return {
    header: server.header || "Authorization",
    needsCredential: server.needsCredential !== false,
    writeTools: server.writeTools === true,
    members: Array.isArray(server.members) ? [...server.members].sort() : null,
  };
}

interface StaffMcpView {
  orgMode: boolean;
  /** The runtime the servers are listed for: a transport refusal is told in its terms. */
  harness?: string;
  staffMcpSupported: boolean;
  servers: ServerRow[];
  users: Array<{ username: string; credentials: Record<string, string> }>;
  /** False when the change was saved but the assistant's configuration could not be updated. */
  applied?: boolean;
}

const REASON_KEYS: Record<string, string> = {
  transport: "users.staffMcp.reason.transport",
  urlCredential: "users.staffMcp.reason.urlCredential",
  unusable: "users.staffMcp.reason.unusable",
  missing: "users.staffMcp.reason.missing",
  insecure: "users.staffMcp.reason.insecure",
};

function parseView(data: unknown): StaffMcpView | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Partial<StaffMcpView>;
  if (!Array.isArray(d.servers) || !Array.isArray(d.users)) return null;
  return { orgMode: d.orgMode === true, harness: typeof d.harness === "string" ? d.harness : undefined, staffMcpSupported: d.staffMcpSupported !== false, servers: d.servers, users: d.users, applied: d.applied };
}

/** The granted list as the server holds it. */
function grantsOf(view: StaffMcpView): Record<string, Grant> {
  const map: Record<string, Grant> = {};
  for (const server of view.servers) if (server.granted) map[server.name] = grantOf(server);
  return map;
}

/** A granted list as one string, independent of the order servers were ticked in. */
function canon(grants: Record<string, Grant>): string {
  return JSON.stringify(Object.keys(grants).sort().map((name) => [name, grants[name].header, grants[name].needsCredential, grants[name].writeTools, grants[name].members]));
}

/** The body that saves a granted list. */
function grantsBody(grants: Record<string, Grant>) {
  return { servers: Object.fromEntries(Object.entries(grants).map(([name, grant]) => [name, { ...grant }])) };
}

export default function StaffMcpCard({ users, orgMode }: { users: string[]; orgMode: boolean }) {
  const { t } = useT();
  const [view, setView] = useState<StaffMcpView | null>(null);
  const [granted, setGranted] = useState<Record<string, Grant>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [notApplied, setNotApplied] = useState(false);

  /**
   * The server's view. The grant DRAFT follows it only when it holds no
   * unsaved edit (or the grants themselves were just saved), so saving a
   * member's credential never throws away a grant being edited.
   */
  const viewRef = useRef<StaffMcpView | null>(null);
  const adopt = useCallback((next: StaffMcpView, replaceDraft: boolean) => {
    const prev = viewRef.current;
    viewRef.current = next;
    setView(next);
    setGranted((draft) => (replaceDraft || !prev || canon(draft) === canon(grantsOf(prev)) ? grantsOf(next) : draft));
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/settings/staff-mcp", { cache: "no-store" });
      const parsed = parseView(await res.json().catch(() => null));
      // A box whose route refuses (another user, an old server) shows nothing;
      // a read that failed says so and offers a retry.
      if (res.status === 403 || res.status === 404) return;
      if (res.ok && parsed) {
        setLoadFailed(false);
        adopt(parsed, false);
      } else {
        setLoadFailed(true);
      }
    } catch {
      setLoadFailed(true);
    }
  }, [adopt]);

  // Re-read when the users or the switch change: a new user gets a row.
  const usersKey = users.join("\n");
  useEffect(() => { void load(); }, [load, usersKey, orgMode]);

  const post = async (key: string, body: unknown) => {
    setBusy(key);
    setError(null);
    setSaved(null);
    try {
      const res = await fetch("/setup-api/settings/staff-mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      const parsed = parseView(data);
      if (!res.ok || !parsed) {
        // The catalogue's sentence, and the route's own reason under it.
        const detail = (data as { error?: unknown } | null)?.error;
        setError(typeof detail === "string" ? `${t("users.staffMcp.failed")} ${detail}` : t("users.staffMcp.failed"));
        return false;
      }
      adopt(parsed, key === "grants");
      setNotApplied(parsed.applied === false);
      setSaved(key);
      return true;
    } catch {
      setError(t("users.staffMcp.failed"));
      return false;
    } finally {
      setBusy(null);
    }
  };

  if (!view) {
    if (!loadFailed) return null;
    return (
      <Section bare testId="staff-mcp-card" title={t("users.staffMcp.title")}>
        <Note tone="warn" action={<Button small onClick={() => void load()} testId="staff-mcp-retry">{t("users.staffMcp.retry")}</Button>}>{t("users.staffMcp.loadFailed")}</Note>
      </Section>
    );
  }

  const grantedServers = view.servers.filter((s) => s.granted);
  const dirty = canon(granted) !== canon(grantsOf(view));
  const edit = (name: string, change: Partial<Grant>) => setGranted({ ...granted, [name]: { ...granted[name], ...change } });
  const reaches = (server: ServerRow, username: string) => !Array.isArray(server.members) || server.members.includes(username);
  const credentialServers = grantedServers.filter((s) => s.needsCredential !== false);
  const off = busy !== null;
  const why = (server: ServerRow) => (!server.usable && server.reason
    ? t("users.staffMcp.notUsable", { reason: t(server.reason === "transport" && view.harness === "hermes" ? "users.staffMcp.reason.transportHermes" : REASON_KEYS[server.reason] ?? "users.staffMcp.reason.unusable") })
    : undefined);

  return (
    <Section testId="staff-mcp-card" title={t("users.staffMcp.title")} about={<>{t("users.staffMcp.hint")}{!orgMode && <> {t("users.staffMcp.orgOff")}</>}</>}>
      {!view.staffMcpSupported && <Pad testId="staff-mcp-hermes"><p>{t("users.staffMcp.hermes")}</p></Pad>}
      {view.staffMcpSupported && view.servers.length === 0 && <Pad testId="staff-mcp-none"><p className="k-small">{t("users.staffMcp.none")}</p></Pad>}

      {view.staffMcpSupported && view.servers.length > 0 && (
        <ul className="set-rows" data-testid="staff-mcp-servers">
          {view.servers.map((server) => {
            const grant = Object.hasOwn(granted, server.name) ? granted[server.name] : null;
            return (
              <li key={server.name}>
                <Row label={server.name} help={why(server)}>
                  <Switch on={!!grant} label={t("users.staffMcp.allow", { name: server.name })} disabled={!(server.usable || server.granted) || off} testId={`staff-mcp-grant-${server.name}`}
                    onChange={(on) => { const next = { ...granted }; if (on) next[server.name] = grantOf(server); else delete next[server.name]; setGranted(next); }} />
                </Row>
                {grant && (
                  <div className="set-deeper">
                    <div data-testid={`staff-mcp-who-${server.name}`}>
                      <Choices label={t("users.staffMcp.who")} name={`staff-mcp-who-${server.name}`} disabled={off} value={grant.members === null ? "all" : "some"} onPick={(id) => edit(server.name, { members: id === "all" ? null : grant.members ?? [] })}
                        options={[{ id: "all", label: t("users.staffMcp.allStaff"), testId: `staff-mcp-all-${server.name}` }, { id: "some", label: t("users.staffMcp.someStaff"), testId: `staff-mcp-some-${server.name}` }]} />
                      {grant.members !== null && (
                        <div className="set-deeper">
                          {view.users.length === 0 && <p className="k-small">{t("users.staffMcp.noUsers")}</p>}
                          {view.users.map((user) => {
                            const members = grant.members ?? [];
                            return <Check key={user.username} on={members.includes(user.username)} disabled={off} label={user.username} testId={`staff-mcp-member-${server.name}-${user.username}`} onChange={(on) => edit(server.name, { members: (on ? [...members, user.username] : members.filter((m) => m !== user.username)).sort() })} />;
                          })}
                        </div>
                      )}
                    </div>
                    <Check on={grant.needsCredential} disabled={off} label={t("users.staffMcp.needsCredential")} testId={`staff-mcp-needs-credential-${server.name}`} onChange={(needsCredential) => edit(server.name, { needsCredential })} />
                    {grant.needsCredential && <div className="set-deeper"><Field label={t("users.staffMcp.header")} type="text" value={grant.header} maxLength={64} spellCheck={false} testId={`staff-mcp-header-${server.name}`} onChange={(e) => edit(server.name, { header: e.target.value.trim() })} /></div>}
                    <Check on={grant.writeTools} disabled={off} label={t("users.staffMcp.writeTools")} testId={`staff-mcp-write-tools-${server.name}`} onChange={(writeTools) => edit(server.name, { writeTools })} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {view.staffMcpSupported && view.servers.length > 0 && (
        <Pad><Buttons><Button busy={busy === "grants"} disabled={!dirty || off} onClick={() => void post("grants", grantsBody(granted))} testId="staff-mcp-save-grants">{t(busy === "grants" ? "users.staffMcp.saving" : "users.staffMcp.save")}</Button></Buttons></Pad>
      )}

      {view.staffMcpSupported && credentialServers.length > 0 && (
        <Pad testId="staff-mcp-credentials">
          <h4 className="k-row-label">{t("users.staffMcp.credentials")}</h4>
          {view.users.length === 0 && <p className="k-small">{t("users.staffMcp.noUsers")}</p>}
          {view.users.flatMap((user) =>
            credentialServers.filter((server) => reaches(server, user.username)).map((server) => {
              const key = `${user.username}\n${server.name}`;
              const masked = user.credentials[server.name];
              return (
                <div key={key} data-testid={`staff-mcp-cred-${user.username}-${server.name}`}>
                  <div className="k-join">
                    <SecretField label={t("users.staffMcp.credentialFor", { user: user.username, server: server.name })} show={t("login.showKey")} hide={t("login.hideKey")} value={drafts[key] ?? ""} placeholder={t("users.staffMcp.placeholder")} maxLength={4096}
                      onChange={(e) => setDrafts({ ...drafts, [key]: e.target.value })} testId={`staff-mcp-cred-input-${user.username}-${server.name}`} />
                    <Button disabled={!(drafts[key] ?? "").trim() || off} testId={`staff-mcp-cred-save-${user.username}-${server.name}`}
                      onClick={() => void post(key, { username: user.username, server: server.name, credential: drafts[key] }).then((ok) => { if (ok) setDrafts((d) => ({ ...d, [key]: "" })); })}>{t("users.staffMcp.set")}</Button>
                    {masked && <Button kind="quiet" tone="bad" disabled={off} onClick={() => void post(key, { username: user.username, server: server.name, credential: null })}>{t("users.staffMcp.clear")}</Button>}
                  </div>
                  <span className="k-help">{masked ?? t("users.staffMcp.notSet")}{saved === key && <b style={{ color: "var(--k-good)" }}> {t("users.staffMcp.saved")}</b>}</span>
                </div>
              );
            }),
          )}
        </Pad>
      )}

      {(((saved === "grants" || saved === "apply-retry") && !notApplied) || notApplied || error) && (
        <Pad>
          {(saved === "grants" || saved === "apply-retry") && !notApplied && <Note tone="good">{t("users.staffMcp.saved")}</Note>}
          {notApplied && <Note tone="bad" testId="staff-mcp-not-applied" action={<Button small disabled={off} onClick={() => void post("apply-retry", grantsBody(grantsOf(view)))} testId="staff-mcp-apply-retry">{t("users.staffMcp.retry")}</Button>}>{t("users.staffMcp.notApplied")}</Note>}
          {error && <Note tone="bad">{error}</Note>}
        </Pad>
      )}
    </Section>
  );
}
