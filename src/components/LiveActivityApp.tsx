"use client";

import { shownPercent } from "@/components/BackgroundTaskProgress";
import { codingModelName } from "@/lib/coding-model-names";
import { useT } from "@/lib/i18n";
import { boxAge, formatBoxTime } from "@/lib/box-clock";
import { stopRequestFor, type ActivityKind, type ActivityRow, type ActivitySource } from "@/lib/live-activity";
import { Bar, Button, Loading, Note, OnePage, PageHeader, Row, Section, State, Status, Tag, type Tone } from "./kit";
import { useActivity, type Ended } from "./live-activity/use-activity";
import "./live-activity/live-activity.css";

/**
 * Live activity (TASK-3702): what is running on the box right now — chat
 * turns, background jobs, coding runs and automations — one row each, with
 * the agent, what it is doing and when it started, how far it is where the box
 * measures it, and a Stop where the kind has one of its own
 * (src/lib/live-activity.ts says which, and which route). Under it, what
 * finished last.
 *
 * Polled, like the background task cards: every five seconds while something
 * runs, slowly while nothing does, and not at all while the page is hidden —
 * it asks again the moment the page is shown.
 */

const KIND_ICON: Record<ActivityKind, string> = {
  chat: "chat_bubble",
  job: "pending_actions",
  coding: "smart_toy",
  automation: "schedule",
};

const SOURCES: readonly ActivitySource[] = ["gateway", "hermes", "coding", "teams", "tasks", "automations"];
const HOW: Record<Exclude<Ended["how"], null>, Tone> = { done: "good", failed: "bad", interrupted: "bad", cancelled: "warn", stopped: "warn" };

/** Who does it, by a name a person knows: a model's id becomes its name, and "main" is only the box's word for its own assistant. */
const NAMED: Record<string, string> = { clawbox: "ClawBox", hermes: "Hermes", openclaw: "OpenClaw", anthropic: "Anthropic", openai: "OpenAI" };
const doneBy = (agent: string | null) => agent === null || agent === "main" ? null : NAMED[agent] ?? codingModelName(agent);

export default function LiveActivityApp() {
  const { t, locale } = useT();
  const { load, now, pending, failed, stop, refresh, taskOf, ended } = useActivity();
  const L = (key: string, params?: Record<string, string | number>) => t(`desktop.liveActivity.${key}`, params);

  const started = (at: number | null): string | null => {
    if (at === null) return null;
    const age = boxAge(at, now);
    if (!age) return null;
    switch (age.unit) {
      case "now":
        return L("startedNow");
      case "minutes":
        return L("startedMinutes", { n: age.n });
      case "hours":
        return L("startedHours", { n: age.n });
      case "days":
        return L("startedDays", { n: age.n });
      default:
        return L("startedAt", { time: formatBoxTime(at) });
    }
  };
  const unavailable = load.state === "ready" ? SOURCES.filter((source) => load.activity.sources[source] === "unavailable") : [];
  const nameOf = (row: { title: string | null; kind: ActivityKind }) => row.title ?? L(`kind.${row.kind}`);

  const running = (row: ActivityRow) => {
    const busy = pending.has(row.id);
    const when = row.state === "queued" ? null : started(row.startedAt);
    const task = taskOf(row);
    const by = doneBy(row.agent);
    const percent = task && row.state === "running" ? shownPercent(task) : null;
    return (
      <li key={row.id}>
        <Row
          icon={KIND_ICON[row.kind]} testId="live-activity-row" data={{ "data-kind": row.kind }} label={<>{nameOf(row)}{row.state !== "running" && <> <Tag>{L(`state.${row.state}`)}</Tag></>}</>}
          help={
            <span className="la-says">
              {row.step && <span className="la-step" data-testid="live-activity-step">{row.step}</span>}
              <span>
                {row.title && <>{L(`kind.${row.kind}`)}</>}
                {by && <>{row.title && " · "}<span>{by}</span></>}
                {when && <>{(row.title || by) && " · "}<span>{when}</span></>}
              </span>
              {failed.has(row.id) && <span role="alert"><Status tone="bad">{L("stopFailed")}</Status></span>}
            </span>
          }
        >
          {stopRequestFor(row) !== null && (
            <Button small icon="stop_circle" busy={busy} disabled={busy} onClick={() => void stop(row)} aria-label={L("stopLabel", { name: nameOf(row) })}>{busy ? L("stopping") : L("stop")}</Button>
          )}
        </Row>
        {percent !== null && <div className="la-far"><Bar percent={percent} label={nameOf(row)} /><span>{new Intl.NumberFormat(locale, { style: "percent" }).format(percent / 100)}</span></div>}
      </li>
    );
  };

  const over = (one: Ended) => {
    const day = new Date(one.at).toDateString() === new Date(now).toDateString();
    const at = new Date(one.at).toLocaleString(locale, day ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    return (
      <li key={one.id}>
        <Row icon={KIND_ICON[one.kind]} label={nameOf(one)} help={[one.title && L(`kind.${one.kind}`), doneBy(one.agent), at].filter(Boolean).join(" · ")} testId="live-activity-ended">
          {one.how && <Status tone={HOW[one.how]}>{L(`ended.${one.how}`)}</Status>}
        </Row>
      </li>
    );
  };

  return (
    <OnePage label={L("title")} testId="live-activity">
      <PageHeader title={L("title")} about={L("subtitle")} />
      {unavailable.length > 0 && (
        <Note tone="warn" testId="live-activity-unavailable">
          {L("unavailable", { sources: unavailable.map((source) => L(`source.${source}`)).join(", ") })}
        </Note>
      )}
      {load.state === "loading" ? <Loading label={L("loading")} />
        : load.state === "owner_only" ? <State icon="lock" title={L("ownerOnly")} />
          : load.state === "failed" ? <State icon="cloud_off" title={L("readFailed")} action={<Button kind="main" icon="refresh" onClick={() => void refresh()}>{L("tryAgain")}</Button>}>{L("readFailedHint")}</State>
            : load.activity.rows.length === 0 ? <State icon="check_circle" title={L("empty")} testId="live-activity-empty">{L("emptyHint")}</State>
              : <Section bare testId="live-activity-now"><ul className="k-plate" aria-label={L("title")}>{load.activity.rows.map(running)}</ul></Section>}
      {load.state === "ready" && ended.length > 0 && <Section bare title={L("endedTitle")} testId="live-activity-finished"><ul className="k-plate">{ended.map(over)}</ul></Section>}
    </OnePage>
  );
}
