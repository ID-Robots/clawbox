"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import StatusMessage from "./StatusMessage";
import Switch from "./CodingAgentSwitch";

const ROUTE = "/setup-api/settings/admin-users";

interface AdminUser {
  username: string;
  /** Which account of that name: sent back with a change. */
  createdAt: string;
  admin: boolean;
}

/** The route's list, or null when the answer is not one: refused, an older server, an error page. */
async function readList(res: Response): Promise<AdminUser[] | null> {
  if (!res.ok) return null;
  const users = ((await res.json().catch(() => null)) as { users?: unknown } | null)?.users;
  return Array.isArray(users)
    ? users.filter((u): u is AdminUser => typeof u?.username === "string" && typeof u.createdAt === "string" && typeof u.admin === "boolean")
    : null;
}

/**
 * Settings → System → Users, "Admin" (TASK-3981): the box's other users, a
 * switch each. The route answers the owner alone and lists nobody where the
 * mark does nothing (Hermes, an organisation box), so no card is drawn there.
 * `roster` changes when a user is added or removed, and the list is read again.
 */
export default function AdminUsersCard({ roster }: { roster: string }) {
  const { t } = useT();
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  /** Bumped by Try again; `unread`: the last read failed. */
  const [attempt, setAttempt] = useState(0);
  const [unread, setUnread] = useState(false);
  /** Saves started and finished: a list read across one is older than its answer. */
  const saves = useRef(0);

  useEffect(() => {
    let live = true;
    const before = saves.current;
    // 403 is "not the owner": nothing to show. Anything else without a list is a failed read.
    void fetch(ROUTE, { cache: "no-store" }).then(async (res) => (res.status === 403 ? [] : readList(res))).catch(() => null).then((list) => {
      if (!live) return;
      if (saves.current !== before) {
        setAttempt((n) => n + 1);
        return;
      }
      setUsers(list);
      setUnread(list === null);
    });
    return () => { live = false; };
  }, [attempt, roster]);

  const save = async (user: AdminUser, admin: boolean) => {
    saves.current += 1;
    setBusy(user.username);
    setFailed(false);
    const list = await fetch(ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: user.username, createdAt: user.createdAt, admin }),
    }).then(readList).catch(() => null);
    saves.current += 1;
    setBusy(null);
    // Only this user's switch: a list read meanwhile may already hold someone new.
    const saved = list?.find((u) => u.username === user.username && u.createdAt === user.createdAt);
    if (saved) setUsers((now) => now?.map((u) => (u.username === saved.username && u.createdAt === saved.createdAt ? saved : u)) ?? null);
    else setFailed(true);
  };

  if (!unread && !users?.length) return null;
  return (
    <div className="rounded-xl border border-white/10 p-4" data-testid="admin-users">
      <h4 className="text-sm font-semibold text-white">{t("users.admin.title")}</h4>
      <p className="text-xs text-white/60 mt-1 leading-relaxed">{t("users.admin.hint")}</p>
      {unread && (
        <div className="mt-3 flex items-center gap-3 text-xs text-red-300" role="alert" data-testid="admin-users-unread">
          <span>{t("users.errLoad")}</span>
          <button type="button" onClick={() => setAttempt((n) => n + 1)} data-testid="admin-users-retry" className="rounded-md bg-white/10 px-2 py-0.5 text-xs text-white/80 hover:bg-white/15 cursor-pointer">
            {t("codingAgent.decisions.retry")}
          </button>
        </div>
      )}
      {users?.map((user) => (
        <div key={user.username} className="flex items-center justify-between gap-4 mt-3">
          <span className="min-w-0 truncate text-sm text-white">{user.username}</span>
          <Switch
            checked={user.admin}
            busy={busy === user.username}
            disabled={busy !== null}
            label={`${t("users.admin.title")}: ${user.username}`}
            testId={`admin-user-${user.username}`}
            onChange={(next) => void save(user, next)}
          />
        </div>
      ))}
      {failed && <StatusMessage type="error" message={t("users.shareOpenclaw.failed")} />}
    </div>
  );
}
