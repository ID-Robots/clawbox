"use client";

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Fold, Note, Pad, Row, Switch } from "./kit";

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
 * anyone else sees no card; neither does an owner with no other users. A list
 * that could not be read says so, with Try again.
 */
export default function CodingDecisionAnswerersCard() {
  const { t } = useT();
  const [users, setUsers] = useState<Answerer[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  /** Bumped by Try again; `unread`: the last read failed. */
  const [attempt, setAttempt] = useState(0);
  const [unread, setUnread] = useState(false);

  useEffect(() => {
    let live = true;
    // 403 is "not the owner": nothing to show. Anything else without a list is a failed read.
    void fetch(ROUTE, { cache: "no-store" }).then(async (res) => (res.status === 403 ? [] : readList(res))).catch(() => null).then((list) => {
      if (!live) return;
      setUsers(list);
      setUnread(list === null);
    });
    return () => { live = false; };
  }, [attempt]);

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

  if (!unread && !users?.length) return null;
  return (
    <Fold icon="how_to_vote" title={t("codingAgent.decisionAnswerers.title")} testId="coding-decision-answerers-card" buttonTestId="coding-agent-settings-answerers" keep
      about={unread ? t("codingAgent.decisionAnswerers.readFailed") : users!.filter((u) => u.allowed).map((u) => u.username).join(", ") || undefined}>
      {unread ? (
        <Pad><Note tone="bad" testId="coding-decision-answerers-unread" action={<Button small icon="refresh" onClick={() => setAttempt((n) => n + 1)} testId="coding-decision-answerers-retry">{t("codingAgent.decisions.retry")}</Button>}>{t("codingAgent.decisionAnswerers.readFailed")}</Note></Pad>
      ) : (
        <div className="co-block" data-testid="coding-decision-answerers">
          <Pad><p className="k-small">{t("codingAgent.decisionAnswerers.hint")}</p></Pad>
          {users!.map((user) => (
            <Row key={user.username} icon="person" label={user.username}>
              <Switch on={user.allowed} busy={busy === user.username} disabled={busy !== null} label={user.username} testId={`coding-decision-answerer-${user.username}`} onChange={(next) => void save(user, next)} />
            </Row>
          ))}
          {failed && <Pad><Note tone="bad">{t("codingAgent.decisionAnswerers.failed")}</Note></Pad>}
        </div>
      )}
    </Fold>
  );
}
