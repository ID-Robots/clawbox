"use client";

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import StatusMessage from "./StatusMessage";
import Switch from "./CodingAgentSwitch";
import { CARD } from "./coding-agent-ui";

const ROUTE = "/setup-api/settings/decision-answerers";

interface Answerer {
  username: string;
  /** Which account of that name: sent back with a change. */
  createdAt: string;
  allowed: boolean;
}

/** The route's list, or null when the answer is not one: refused, an older server, an error page. */
async function readList(res: Response): Promise<Answerer[] | null> {
  if (!res.ok) return null;
  const users = ((await res.json().catch(() => null)) as { users?: unknown } | null)?.users;
  return Array.isArray(users)
    ? users.filter((u): u is Answerer => typeof u?.username === "string" && typeof u.createdAt === "string" && typeof u.allowed === "boolean")
    : null;
}

/**
 * Coding Agent settings → "Who else may answer decisions" (TASK-3892): the
 * box's other users, a switch each. The route answers the owner alone, so
 * anyone else sees no card; neither does an owner with no other users.
 */
export default function CodingDecisionAnswerersCard() {
  const { t } = useT();
  const [users, setUsers] = useState<Answerer[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    void fetch(ROUTE, { cache: "no-store" }).then(readList).then((list) => { if (live) setUsers(list); }, () => {});
    return () => { live = false; };
  }, []);

  const save = async ({ username, createdAt }: Answerer, allowed: boolean) => {
    setBusy(username);
    setFailed(false);
    const list = await fetch(ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, createdAt, allowed }),
    }).then(readList).catch(() => null);
    setBusy(null);
    if (list) setUsers(list);
    else setFailed(true);
  };

  if (!users?.length) return null;
  return (
    <div className={CARD} data-testid="coding-decision-answerers">
      <span className="text-xs font-medium text-[var(--text-secondary)]">{t("codingAgent.decisionAnswerers.title")}</span>
      <p className="mt-1.5 text-[11px] text-[var(--text-muted)] leading-relaxed">{t("codingAgent.decisionAnswerers.hint")}</p>
      {users.map((user) => (
        <div key={user.username} className="flex items-center justify-between gap-4 mt-3">
          <span className="min-w-0 truncate text-xs text-[var(--text-primary)]">{user.username}</span>
          <Switch
            checked={user.allowed}
            busy={busy === user.username}
            disabled={busy !== null}
            label={user.username}
            testId={`coding-decision-answerer-${user.username}`}
            onChange={(next) => void save(user, next)}
          />
        </div>
      ))}
      {failed && <StatusMessage type="error" message={t("codingAgent.decisionAnswerers.failed")} />}
    </div>
  );
}
