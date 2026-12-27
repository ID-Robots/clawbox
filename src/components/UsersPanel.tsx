"use client";

// Settings → System → Users (multi-user ClawBox OS; a sidebar row of its own
// until TASK-2130). The owner lists, creates and removes the box's users here
// — SettingsApp draws the tab for the owner only — and every one of them is a
// real Linux account with its own password (src/lib/clawbox-users.ts). The
// owner's own account and the one you are signed in as cannot be removed.
//
// A failure says WHY: each route code has its own translated sentence, the
// box's own reason (the root step's "Error:" line) is shown under it, and a
// box whose system side is older than this build is given the one command
// that repairs it — never a bare "try again".

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import AdminUsersCard from "./AdminUsersCard";
import OpenClawSharingCard from "./OpenClawSharingCard";
import OrgModeCard from "./OrgModeCard";
import StaffMcpCard from "./StaffMcpCard";
import UserLimitsCard from "./UserLimitsCard";
import AuditLogCard from "./AuditLogCard";
import UserPasswordReset from "./UserPasswordReset";
import { checkUsername, USER_PASSWORD_MAX, USER_PASSWORD_MIN } from "@/lib/username-rules";
import { Button, Buttons, Field, Fold, Loading, Note, Pad, Row, SecretField, Section, Tag } from "./kit";

interface UsersListing {
  owner: { username: string };
  users: Array<{ username: string; createdAt: string }>;
  currentUser: string;
  /** Whether a second user could sign in right now; the repair when not. */
  signIn: { available: boolean; repairCommand?: string };
}

// Messages are kept as catalogue KEYS and translated when drawn, so nothing
// here depends on `t`: the list is fetched once, and a language switch
// re-words what is on screen instead of re-fetching it.
type Message = {
  key: string;
  params?: Record<string, string | number>;
  /** The box's own reason, shown as it said it (system output is not translated). */
  detail?: string;
  /** A Terminal command that repairs the failure, shown to copy. */
  command?: string;
};
type Notice = ({ type: "success" | "error" } & Message) | null;

const ERROR_KEYS: Record<string, string> = {
  invalid_username: "users.errInvalidUsername",
  reserved_username: "users.errReserved",
  user_exists: "users.errExists",
  invalid_password: "users.errPassword",
  password_rejected: "users.errPasswordRejected",
  account_check_failed: "users.errAccountCheck",
  root_step_unavailable: "users.errNeedsRepair",
  create_timeout: "users.errCreateTimeout",
  create_failed: "users.errCreateFailed",
  remove_timeout: "users.errRemoveTimeout",
  remove_failed: "users.errRemoveFailed",
  not_found: "users.errNotFound",
  cannot_remove_owner: "users.errCannotRemove",
  cannot_remove_self: "users.errCannotRemove",
  owner_only: "users.errOwnerOnly",
  internal: "users.errInternal",
};

/** The catalogue key for a route's refusal code, or the fallback key. */
function errorKey(code: unknown, fallback: string): string {
  return (typeof code === "string" && ERROR_KEYS[code]) || fallback;
}

const DETAIL_MAX = 300;

/** A route's refusal as a message: its sentence, and what the box said and how to repair it when it said so. */
function refusalMessage(data: unknown, fallback: string): Message {
  const d = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const message: Message = { key: errorKey(d.code, fallback) };
  if (typeof d.detail === "string" && d.detail.trim()) message.detail = d.detail.trim().slice(0, DETAIL_MAX);
  if (typeof d.repairCommand === "string" && d.repairCommand.trim()) message.command = d.repairCommand.trim();
  return message;
}

function parseListing(data: unknown): UsersListing | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as Partial<UsersListing>;
  if (!d.owner || typeof d.owner.username !== "string" || !Array.isArray(d.users)) return null;
  return {
    owner: { username: d.owner.username },
    users: d.users.filter((u) => u && typeof u.username === "string").map((u) => ({
      username: u.username,
      createdAt: typeof u.createdAt === "string" ? u.createdAt : "",
    })),
    currentUser: typeof d.currentUser === "string" ? d.currentUser : d.owner.username,
    signIn: d.signIn && typeof d.signIn === "object" && d.signIn.available === false
      ? { available: false, ...(typeof d.signIn.repairCommand === "string" ? { repairCommand: d.signIn.repairCommand } : {}) }
      : { available: true },
  };
}

/** A command to run once in the Terminal, selectable and copyable. */
function RepairCommand({ command }: { command: string }) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  return (
    <span className="mt-2 flex items-start gap-2">
      <code className="flex-1 min-w-0 break-all select-all rounded-md bg-black/40 px-2 py-1.5 font-mono text-[11px] text-white/85" data-testid="users-repair-command">
        {command}
      </code>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard?.writeText(command).then(() => setCopied(true), () => setCopied(false));
        }}
        className="shrink-0 px-2 h-7 rounded-md text-[11px] text-white/80 bg-white/10 hover:bg-white/15 transition-colors cursor-pointer"
      >
        {copied ? t("users.copied") : t("users.copy")}
      </button>
    </span>
  );
}

/** A message in the current language, with the box's own words and the repair under it. */
function MessageBody({ text, message }: { text: string; message: Message }) {
  const { t } = useT();
  return (
    <span className="block">
      <span className="block">{text}</span>
      {message.detail && <span className="block mt-1 text-[11px] opacity-80" data-testid="users-error-detail">{t("users.boxSaid", { reason: message.detail })}</span>}
      {message.command && <RepairCommand command={message.command} />}
    </span>
  );
}

export default function UsersPanel() {
  // What the scope note says follows the owner's Organisation mode switch
  // (OrgModeCard reports it once read and on every change).
  const [orgMode, setOrgMode] = useState(false);
  // Its section: open on a box in that mode, and never shut under the switch in it.
  const [companyOpen, setCompanyOpen] = useState(false);
  const onOrgMode = useCallback((on: boolean) => { setOrgMode(on); if (on) setCompanyOpen(true); }, []);
  const { t, locale } = useT();
  const [listing, setListing] = useState<UsersListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  /** How many were added: the next one's password starts hidden again. */
  const [created, setCreated] = useState(0);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<Message | null>(null);

  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [resetting, setResetting] = useState<string | null>(null);
  const [resetBusy, setResetBusy] = useState(false);

  /** A stored message, in the current language; the password rule is the one key with a {min}. */
  const say = (key: string, params?: Record<string, string | number>): string =>
    t(key, params ?? (key === "users.errPassword" ? { min: USER_PASSWORD_MIN } : undefined));

  const load = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/users", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setLoadError(errorKey(data?.code, "users.errLoad"));
        return;
      }
      const parsed = parseListing(data);
      if (!parsed) {
        setLoadError("users.errLoad");
        return;
      }
      setListing(parsed);
      setLoadError(null);
    } catch {
      setLoadError("users.errLoad");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const verdict = username ? checkUsername(username) : null;
  const usernameProblem = verdict === "invalid"
    ? t("users.errInvalidUsername")
    : verdict === "reserved"
      ? t("users.errReserved")
      : null;
  const passwordTooShort = password.length > 0 && password.length < USER_PASSWORD_MIN;
  const mismatch = confirm.length > 0 && confirm !== password;
  const canCreate = !creating
    && verdict === "ok"
    && password.length >= USER_PASSWORD_MIN
    && password.length <= USER_PASSWORD_MAX
    && confirm === password;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreate) return;
    setCreating(true);
    setFormError(null);
    setNotice(null);
    try {
      const res = await fetch("/setup-api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setFormError(refusalMessage(data, "users.errCreateFailed"));
        return;
      }
      const parsed = parseListing(data);
      if (parsed) setListing(parsed);
      else await load();
      setNotice({ type: "success", key: "users.created", params: { name: username } });
      setUsername("");
      setPassword("");
      setConfirm("");
      setCreated((n) => n + 1);
    } catch {
      setFormError({ key: "users.errCreateFailed" });
    } finally {
      setCreating(false);
    }
  };

  const handleRemove = async (name: string) => {
    setRemoving(name);
    setNotice(null);
    try {
      const res = await fetch("/setup-api/users", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: name }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setNotice({ type: "error", ...refusalMessage(data, "users.errRemoveFailed") });
        await load();
        return;
      }
      const parsed = parseListing(data);
      if (parsed) setListing(parsed);
      else await load();
      setNotice({ type: "success", key: "users.removed", params: { name } });
    } catch {
      setNotice({ type: "error", key: "users.errRemoveFailed" });
    } finally {
      setRemoving(null);
      setConfirmRemove(null);
    }
  };

  const formatDate = (iso: string): string => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
  };


  return (
    <div className="set-stack" data-testid="settings-users-section">
      {loading && <Loading label={t("loading")} />}
      {!loading && loadError && <Note tone="bad">{say(loadError)}</Note>}
      {!loading && listing && (
        <Section title={t("users.title")} about={t("users.intro")}>
          <ul data-testid="users-list" className="set-rows">
            <li><Row label={listing.owner.username} help={t("users.ownerHint")} icon="shield_person"><Tag>{t("users.ownerBadge")}</Tag>{listing.currentUser === listing.owner.username && <Tag tone="good">{t("users.youBadge")}</Tag>}</Row></li>
            {listing.users.map((u) => {
              const isSelf = u.username === listing.currentUser;
              const confirming = confirmRemove === u.username;
              const busy = removing === u.username;
              const added = formatDate(u.createdAt);
              return (
                <li key={u.username} data-testid={`users-row-${u.username}`}>
                  <Row label={u.username} help={added ? t("users.createdOn", { date: added }) : undefined} icon="person" wrap>
                    {isSelf && <Tag tone="good">{t("users.youBadge")}</Tag>}
                    {!isSelf && !confirming && resetting !== u.username && <Button small disabled={!!removing || resetBusy} testId={`users-reset-open-${u.username}`} onClick={() => { setResetting(u.username); setConfirmRemove(null); setNotice(null); }}>{t("users.resetPassword")}</Button>}
                    {!isSelf && !confirming && <Button small kind="quiet" tone="bad" disabled={!!removing || resetBusy} onClick={() => { setConfirmRemove(u.username); setResetting(null); setNotice(null); }}>{t("users.remove")}</Button>}
                  </Row>
                  {resetting === u.username && !confirming && (
                    <Pad>
                      <UserPasswordReset
                        username={u.username}
                        onBusyChange={setResetBusy}
                        onCancel={() => setResetting((r) => (r === u.username ? null : r))}
                        onDone={() => {
                          // Only this user's form closes, whatever is open by now.
                          setResetting((r) => (r === u.username ? null : r));
                          setNotice({ type: "success", key: "users.resetDone", params: { name: u.username } });
                        }}
                      />
                    </Pad>
                  )}
                  {confirming && (
                    <div className="k-pad" role="alertdialog" aria-label={t("users.removeConfirm", { name: u.username })}>
                      <p>{t("users.removeConfirm", { name: u.username })}</p>
                      <Buttons>
                        <Button kind="danger" busy={busy} onClick={() => void handleRemove(u.username)}>{busy ? t("users.removing") : t("users.removeConfirmButton")}</Button>
                        <Button disabled={busy} onClick={() => setConfirmRemove(null)}>{t("users.cancel")}</Button>
                      </Buttons>
                    </div>
                  )}
                </li>
              );
            })}
            {listing.users.length === 0 && <li><Row label={<span style={{ color: "var(--k-ink-3)" }}>{t("users.empty")}</span>} /></li>}
          </ul>
        </Section>
      )}
      {notice && <Note tone={notice.type === "error" ? "bad" : "good"}>{notice.detail || notice.command ? <MessageBody text={say(notice.key, notice.params)} message={notice} /> : <p>{say(notice.key, notice.params)}</p>}</Note>}

      {/* A box where other users cannot sign in yet. */}
      {listing && !listing.signIn.available && (
        <Note tone="warn" testId="users-signin-unavailable"><p>{t("users.signInUnavailable")}</p>{listing.signIn.repairCommand && <RepairCommand command={listing.signIn.repairCommand} />}</Note>
      )}

      {listing && (
        <form id="set-people-add" onSubmit={handleCreate} data-testid="users-add-form" noValidate>
          <Section title={t("users.addTitle")}>
            <Pad>
              <Field id="users-new-name" label={t("users.username")} value={username} onChange={(e) => { setUsername(e.target.value.trim()); setFormError(null); }} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={32} error={usernameProblem ?? undefined} help={t("users.usernameHint")} />
              <SecretField key={`password-${created}`} id="users-new-password" label={t("users.password")} show={t("login.showPassword")} hide={t("login.hidePassword")} value={password} onChange={(e) => { setPassword(e.target.value); setFormError(null); }} autoComplete="new-password" maxLength={USER_PASSWORD_MAX} error={passwordTooShort ? t("users.errPassword", { min: USER_PASSWORD_MIN }) : undefined} />
              <SecretField key={`confirm-${created}`} id="users-new-confirm" label={t("users.confirmPassword")} show={t("login.showPassword")} hide={t("login.hidePassword")} value={confirm} onChange={(e) => { setConfirm(e.target.value); setFormError(null); }} autoComplete="new-password" maxLength={USER_PASSWORD_MAX} error={mismatch ? t("users.errMismatch") : undefined} />
              {formError && <Note tone="bad">{formError.detail || formError.command ? <MessageBody text={say(formError.key, formError.params)} message={formError} /> : <p>{say(formError.key, formError.params)}</p>}</Note>}
              <Buttons><Button type="submit" kind="main" icon="person_add" busy={creating} disabled={!canCreate}>{creating ? t("users.creating") : t("users.create")}</Button></Buttons>
            </Pad>
          </Section>
        </form>
      )}

      {/* What another user gets: on an organisation box, much less. */}
      <Section title={t("users.scopeTitle")}>
        <Pad><p data-testid="users-scope-note">{t(orgMode ? "users.scopeNoteOrg" : "users.scopeNote")}</p><p className="k-small">{t("users.trustNote")}</p></Pad>
      </Section>
      {/* The owner may share OpenClaw (hidden from anyone else). */}
      {/* Who the owner made an admin (hidden from anyone else, on Hermes and on an organisation box). */}
      {listing && <AdminUsersCard roster={JSON.stringify([orgMode, listing.users])} />}
      <OpenClawSharingCard />
      {/* For a box a company or a shared house runs: the staff mode, its tools, the limits, and who did what. */}
      <Fold bare keep icon="domain" title={t("set.people.company")} about={t("set.people.companyAbout")} open={companyOpen} onToggle={setCompanyOpen} buttonTestId="settings-people-company">
        <div className="set-stack">
          {/* There while shut too: the page above says what this one has read. */}
          <OrgModeCard onChange={onOrgMode} />
          {companyOpen && (
            <>
              {listing && <StaffMcpCard users={listing.users.map((u) => u.username)} orgMode={orgMode} />}
              <UserLimitsCard />
              <AuditLogCard />
            </>
          )}
        </div>
      </Fold>
    </div>
  );
}
