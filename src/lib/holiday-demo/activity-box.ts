"use client";

import { json, wait, type AppAsk, type AppBox } from "./app-boxes";
import { codingDesk } from "./coding-box";

const URL_NOW = "/setup-api/activity";
const TASKS = "/setup-api/background-jobs/tasks";
const MIN = 60_000;

interface Running { id: string; kind: "chat" | "job" | "coding" | "automation"; agent: string | null; title: string | null; state: "running" | "queued" | "paused"; step: string | null; startedAt: number | null; stop: Record<string, string> | null; /** When it is over by itself. */ ends?: number }

/** The pretend box's answers for Live Activity: a few things at work that go on, end, and can be stopped. */
export function activityBox({ state, person, locale, harness }: AppAsk): AppBox {
  const bg = locale === "bg";
  const say = (en: string, inBg: string) => (bg ? inBg : en);
  const born = Date.now();
  const steps = [say("Reading the seed list", "Чете списъка със семена"), say("Searching the web", "Търси в интернет"), say("Writing the answer", "Пише отговора")];
  const DOWNLOAD_MS = 4 * MIN;
  const chat = (key: string) => (harness === "hermes" ? { kind: "hermes", sessionKey: key } : { kind: "gateway", sessionKey: key });
  // A job in the background also has the desktop's own card in the corner, over the windows: not on an ordinary day.
  let running: Running[] = state === "new" ? [] : [
    { id: `${harness === "hermes" ? "hermes" : "gateway"}:main`, kind: "chat", agent: "main", title: say("What to sow in January", "Какво се сее през януари"), state: "running", step: steps[0], startedAt: born - 40_000, stop: chat("main"), ends: born + 90_000 },
    { id: "automation:morning", kind: "automation", agent: null, title: say("Morning summary", "Сутрешно обобщение"), state: "running", step: null, startedAt: born - 3 * MIN, stop: null, ends: born + 3 * MIN },
    ...(state === "attention" ? [{ id: "task:voice", kind: "job" as const, agent: "clawbox", title: say("Downloading a new voice", "Изтегляне на нов глас"), state: "running" as const, step: say("Fetching the files", "Сваля файловете"), startedAt: born - 2 * MIN, stop: { kind: "task", taskId: "voice" }, ends: born + DOWNLOAD_MS }, { id: "automation:tidy", kind: "automation" as const, agent: null, title: say("Tidy up the downloads folder, sort the pictures by year and tell me what can be deleted", "Подреждане на папката с изтегленото, сортиране на снимките по години и списък какво може да се изтрие"), state: "queued" as const, step: null, startedAt: born - MIN, stop: null }] : []),
  ];
  const task = (id: string, title: string, how: string, finishedAt: number | null, percent: number | null) => ({ id, kind: "demo", group: id, title, label: title, state: how, steps: [], status: null, completed: percent, total: percent === null ? null : 100, percent, etaSeconds: null, startedAt: born - 10 * MIN, updatedAt: Date.now(), finishedAt, error: null, log: [], logCount: 0, dismissed: true, cancellable: true, cancelRequested: false, queuedAt: null, queuedBehind: null, lanes: [], needs: null, meta: null, result: null });
  const done = state === "new" ? [] : [
    task("backup", say("Backup of the box", "Резервно копие на кутията"), "succeeded", born - 5 * 60 * MIN, 100),
    task("update-check", say("Looking for updates", "Проверка за обновления"), "succeeded", born - 26 * 60 * MIN, 100),
    ...(state === "attention" ? [task("image", say("Drawing model", "Модел за рисуване"), "failed", born - 90 * MIN, 40)] : []),
  ];
  const far = () => Math.min(100, Math.round(34 + (66 * (Date.now() - born)) / DOWNLOAD_MS));
  /** The Coding Agent's own tasks, as its box has them: stopped here, they are stopped there. */
  const tasks = (): Running[] => (codingDesk()?.atWork() ?? []).filter((run) => !run.team).map((run) => ({ id: `run:${run.id}`, kind: "coding", agent: run.model ?? null, title: run.task.split("\n")[0], state: run.status === "paused" ? "paused" : "running", step: run.todos?.find((step) => step.status === "in_progress")?.content ?? null, startedAt: run.startedAt, stop: { kind: "run", runId: run.id } }));
  const settle = () => {
    const now = Date.now();
    for (const row of running) if (row.id === "task:voice" && row.ends && row.ends <= now) done.unshift(task("voice", row.title!, "succeeded", now, 100));
    running = running.filter((row) => !row.ends || row.ends > now);
    for (const row of running) if (row.kind === "chat") row.step = steps[Math.min(2, Math.floor((now - born) / 15_000))];
  };

  return async ({ method, url, body }) => {
    const path = url.pathname;
    const drop = async (id: string) => {
      await wait(500);
      const at = running.findIndex((row) => row.id === id);
      if (at < 0) return json({ error: "Not running.", code: "not_running" }, 409);
      if (id.startsWith("task:")) done.unshift(task(id.slice(5), running[at].title!, "cancelled", Date.now(), far()));
      running.splice(at, 1);
      return json({ ok: true });
    };
    if (path === URL_NOW) {
      await wait(200);
      if (person === "member" || person === "staff") return json({ error: "Only the owner.", code: "owner_only" }, 403);
      if (method === "POST") return drop(`gateway:${String(body.sessionKey ?? "")}`);
      if (state === "trouble") return json({ runtime: harness, rows: [], sources: {}, error: "read_failed" });
      settle();
      return json({
        runtime: harness, rows: [...running, ...tasks()].map((row) => ({ id: row.id, kind: row.kind, runtime: harness, agent: row.agent, title: row.title, state: row.state, step: row.step, startedAt: row.startedAt, stop: row.stop })),
        sources: { [harness === "hermes" ? "hermes" : "gateway"]: "ok", coding: "ok", tasks: "ok", automations: state === "attention" ? "unavailable" : "ok" },
      });
    }
    if (path === "/setup-api/hermes/chat" && method === "DELETE" && url.searchParams.get("sessionKey") === "main" && running.some((row) => row.id === "hermes:main")) return drop("hermes:main");
    if (path === TASKS) {
      if (method === "POST") {
        const id = String(body.id ?? "");
        if (body.action === "cancel" && running.some((row) => row.id === `task:${id}`)) return drop(`task:${id}`);
        return null;
      }
      // Only this window asks for the whole list; Settings' own pages ask for one kind and are answered by their own box.
      if (url.searchParams.size > 0) return null;
      settle();
      return json({ tasks: [...running.filter((row) => row.id.startsWith("task:")).map((row) => task(row.id.slice(5), row.title!, row.state, null, row.state === "running" ? far() : null)), ...done] });
    }
    return null;
  };
}
