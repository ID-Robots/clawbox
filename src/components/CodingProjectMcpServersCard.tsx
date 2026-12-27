"use client";

/**
 * A project's MCP SERVERS on its page (src/lib/project-mcp-servers.ts): which
 * servers this project's coding runs start with beside the browser tools every
 * run has — the servers this box's harness is configured with (a project
 * tracker, say) and "ClawBox read-only tools".
 *
 * Every box is UNTICKED until the owner ticks it: a project nobody opened this
 * card for runs with exactly the tools it always had. Names only — a server's
 * credentials stay in the harness's own config and never reach this page.
 *
 * Folded to one line until opened, like the run notes above it.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useTr } from "@/lib/i18n-floor";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";
import { Button, Check, Note, Status } from "./kit";

interface Option {
  id: string;
  kind: "clawbox" | "harness";
  harness?: "openclaw" | "hermes";
  transport?: "stdio" | "http" | "sse" | null;
  usable: boolean;
  /** The box's own English sentence, the floor when the code has no translation. */
  reason?: string;
  /** Why a run cannot use it, as a stable code the card words in the owner's language. */
  reasonCode?: string;
}

interface Answer {
  selected: string[];
  options: Option[];
  unreadable: string[];
}

export default function CodingProjectMcpServersCard({ project, onTicked }: {
  project: string;
  /** Told how many servers are ticked after every read and save — the host carries the count on its Setup tab. */
  onTicked?: (n: number) => void;
}) {
  const tr = useTr();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The route answers the owner alone: a second ClawBox user has no list here.
  const [ownerOnly, setOwnerOnly] = useState(false);
  // A read that started for another project must not paint over this one.
  const scope = useRef(0);

  const take = (data: Answer) => {
    setAnswer({
      selected: Array.isArray(data.selected) ? data.selected : [],
      options: Array.isArray(data.options) ? data.options : [],
      unreadable: Array.isArray(data.unreadable) ? data.unreadable : [],
    });
  };

  const load = useCallback(async () => {
    const mine = ++scope.current;
    try {
      const res = await fetch(`/setup-api/coding-agent/mcp-servers?project=${encodeURIComponent(project)}`, { cache: "no-store" });
      if (mine !== scope.current) return;
      if (res.status === 403) {
        const refusal = await res.json().catch(() => null) as { code?: unknown } | null;
        if (mine === scope.current && refusal?.code === "owner_only") {
          setOwnerOnly(true);
          return;
        }
      }
      if (!res.ok) {
        setError(tr("codingAgent.mcpServers.loadFailed", "Could not read this project's MCP servers."));
        return;
      }
      take(await res.json() as Answer);
      setError(null);
    } catch {
      if (mine === scope.current) setError(tr("codingAgent.mcpServers.loadFailed", "Could not read this project's MCP servers."));
    }
  }, [project, tr]);

  useEffect(() => {
    if (!SECRET_SCOPE_RE.test(project)) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A counter, not a node: the newest value is the one to move past.
    return () => { scope.current++; };
  }, [load, project]);

  const toggle = async (id: string, on: boolean) => {
    if (!answer) return;
    const next = on ? [...answer.selected, id] : answer.selected.filter((name) => name !== id);
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/mcp-servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project, servers: next }),
      });
      const data = await res.json().catch(() => null) as (Answer & { error?: unknown }) | null;
      if (!res.ok || !data) {
        setError(typeof data?.error === "string" && data.error ? data.error : tr("codingAgent.mcpServers.saveFailed", "The change could not be saved."));
        return;
      }
      take(data);
    } catch {
      setError(tr("codingAgent.mcpServers.saveFailed", "The change could not be saved."));
    } finally {
      setBusy(false);
    }
  };

  const ticked = answer?.selected.length ?? 0;
  useEffect(() => {
    if (answer) onTicked?.(answer.selected.length);
  }, [answer, onTicked]);
  const label = (option: Option) => option.kind === "clawbox" ? tr("codingAgent.mcpServers.clawboxReadOnly", "ClawBox read-only tools") : option.id;
  const detail = (option: Option): string => {
    if (option.kind === "clawbox") {
      return tr("codingAgent.mcpServers.clawboxReadOnlyHint", "This box's device status, logs, apps, projects and runs — tools that read and change nothing.");
    }
    const harness = option.harness === "hermes" ? "Hermes" : option.harness === "openclaw" ? "OpenClaw" : "";
    return [harness, option.transport ?? ""].filter(Boolean).join(" · ");
  };

  // A folder whose name is no project scope (a space, a dot) cannot have a
  // list of its own: the same rule its secrets live under.
  if (!SECRET_SCOPE_RE.test(project)) return null;
  if (ownerOnly) return <p className="k-help" data-testid="coding-project-mcp-servers-owner-only">{tr("codingAgent.app.ownerOnly", "Only the owner of this ClawBox can see and change this.")}</p>;

  return (
    <div className="co-fold" data-testid="coding-project-mcp-servers">
      <p className="k-small">{tr("codingAgent.mcpServers.help", "Servers this project's coding runs start with, beside the browser tools every run has. Nothing is ticked until you tick it.")}</p>
      {/* How many are allowed, in words: with none it is the browser tools alone. */}
      <p data-testid="coding-project-mcp-servers-count">
        {answer === null
          ? !error && <Status tone="busy">{tr("codingAgent.app.reading", "Reading…")}</Status>
          : ticked > 0 ? tr("codingAgent.mcpServers.count", "{n} for this project's runs", { n: ticked }) : tr("codingAgent.mcpServers.none", "browser tools only")}
        {answer === null && error}
      </p>
      {answer === null && error && <Button small icon="refresh" onClick={() => void load()} testId="coding-project-mcp-servers-retry">{tr("retry", "Retry")}</Button>}
      {answer && answer.options.length === 0 && <p className="k-small" data-testid="coding-project-mcp-servers-empty">{tr("codingAgent.mcpServers.empty", "This box's harness has no other MCP server configured.")}</p>}
      {answer && answer.options.length > 0 && (
        <ul className="co-checks" data-testid="coding-project-mcp-servers-list">
          {answer.options.map((option) => {
            const checked = answer.selected.includes(option.id);
            return (
              <li key={`${option.kind}-${option.id}`}>
                <Check
                  on={checked} disabled={busy || (!option.usable && !checked)} onChange={(on) => void toggle(option.id, on)} label={label(option)} testId={`coding-project-mcp-server-${option.id}`}
                  help={<>
                    {detail(option)}
                    {!option.usable && option.reason && <span className="co-warn co-line2">{tr("codingAgent.mcpServers.unusable", "A run cannot use it: {reason}", { reason: option.reasonCode ? tr(`codingAgent.mcpServers.reason.${option.reasonCode}`, option.reason) : option.reason })}</span>}
                  </>}
                />
              </li>
            );
          })}
        </ul>
      )}
      {answer && answer.unreadable.length > 0 && (
        <Note tone="warn" live={false} testId="coding-project-mcp-servers-unreadable">
          {tr("codingAgent.mcpServers.unreadable", "Could not read the {harness} config, so its servers are not listed.", { harness: answer.unreadable.map((h) => (h === "hermes" ? "Hermes" : "OpenClaw")).join(", ") })}
        </Note>
      )}
      {error && answer && <Note tone="bad" title={error} testId="coding-project-mcp-servers-error" />}
    </div>
  );
}
