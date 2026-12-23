"use client";

import { json, wait, type AppAsk, type AppBox } from "./app-boxes";

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FOLDER = "/setup-api/clawkeep";

interface Copy { name: string; size_bytes: number; last_modified_ms: number; label: string | null; locked: boolean }

/** The pretend box's answers for ClawKeep: the state, the copies, the hour, pairing, the password, the check of the box. */
export function clawkeepBox({ state, harness }: AppAsk): AppBox {
  const hermes = harness === "hermes";
  const fresh = state === "new";
  const attention = state === "attention";
  const named = (at: number) => `${new Date(at).toISOString().replace(/:/g, "-").replace("Z", "+00-00")}-${harness}-backup.tar.gz.enc`;
  const copy = (at: number, size: number, label: string | null = null, locked = false): Copy => ({ name: named(at), size_bytes: size, last_modified_ms: at, label, locked });

  const now = Date.now();
  let copies: Copy[] = fresh ? [] : [
    copy(now - 6 * HOUR, 412 * MB),
    copy(now - 30 * HOUR, 409 * MB, "Before the garden planner"),
    ...Array.from({ length: 10 }, (_, i) => copy(now - (i + 2) * DAY - 6 * HOUR, (405 - i * 4) * MB)),
    copy(now - 40 * DAY, 288 * MB, "The day everything worked, with all of Mira's recipes and the first photographs of the greenhouse", true),
  ];
  let paired = !fresh;
  let setupComplete = !fresh;
  let password: string | null = fresh ? null : "garden house";
  let pairing: number | null = null;
  let run: { from: number; label: string | null } | null = null;
  let refused = attention;
  let schedule = { enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0, retentionKeepLast: 14 };
  let armedAt = now - 60 * DAY;
  let scan: { from: number } | null = null;
  let repair: { from: number } | null = null;
  let autoFix = false;
  let aiReview = false;
  let lastRepair: Record<string, unknown> | null = null;

  const refusal = () => ({ kind: "quota_full", atMs: Date.now() - 6 * HOUR, neededBytes: 416 * MB, usedBytes: 4.7 * GB, quotaBytes: 5 * GB });
  const STEPS: [string, number][] = [["starting", 1500], ["archiving", 4500], ["encrypting", 3000], ["uploading", 9000], ["checking-stats", 1500]];
  const RUN_MS = STEPS.reduce((all, [, ms]) => all + ms, 0);
  const at = () => {
    let left = Date.now() - (run?.from ?? 0);
    for (const [step, ms] of STEPS) { if (left < ms) return { step, part: left / ms }; left -= ms; }
    return { step: "checking-stats", part: 1 };
  };
  const nextRun = () => {
    if (!schedule.enabled || !paired) return 0;
    const [h, m] = schedule.timeOfDay.split(":").map(Number);
    const next = new Date(); next.setHours(h, m, 0, 0);
    while (next.getTime() <= Date.now() || (schedule.frequency === "weekly" && next.getDay() !== schedule.weekday)) next.setDate(next.getDate() + 1);
    return next.getTime();
  };
  const status = () => {
    const doing = run ? at() : null;
    const total = 414 * MB;
    return {
      paired, setupComplete, configured: paired, server: "https://openclawhardware.dev", agent: harness,
      lastBackupAtMs: refused ? now - 4 * DAY : copies[0]?.last_modified_ms ?? 0,
      lastHeartbeatAtMs: run ? Date.now() : refused ? now - 6 * HOUR : copies[0]?.last_modified_ms ?? 0,
      lastHeartbeatStatus: run ? "running" : refused ? "error" : copies.length ? "ok" : "",
      currentStep: doing?.step ?? "", currentStepAtMs: run ? Date.now() - 800 : 0,
      cloudBytes: copies.reduce((sum, c) => sum + c.size_bytes, 0), snapshotCount: copies.length,
      uploadBytesTotal: doing?.step === "uploading" ? total : 0, uploadBytesDone: doing?.step === "uploading" ? Math.round(total * doing.part) : 0, uploadStartedAtMs: run ? run.from + 9000 : 0,
      openclawInstalled: true, daemonInstalled: true, archiverReady: true, backupContainsCredentials: true,
      schedule, nextRunAtMs: nextRun(), scheduleArmedAtMs: armedAt, encryptionConfigured: password !== null,
      ...(attention ? {
        leftOutCount: 3, leftOutBytes: 1.2 * GB,
        largeArchives: [{ path: "~/files/old-phone/photos-2024.zip", bytes: 240 * MB }], largeArchiveCount: 1, largeArchiveBytes: 240 * MB,
        skippedLinks: [{ path: "~/files/music", target: "/media/usb/music" }, { path: "~/files/old", target: "../gone" }], skippedLinkCount: 2,
      } : {}),
      lastRefusal: refused ? refusal() : null,
      securityScanRunning: scan !== null,
    };
  };
  const facts = {
    updates: { checked: true, total: 6, security: attention ? 2 : 0, packages: [...(attention ? [{ name: "openssl", security: true }, { name: "libssl3", security: true }] : []), { name: "curl", security: false }, { name: "tzdata", security: false }] },
    portsChecked: true,
    ports: [{ proto: "tcp", address: "0.0.0.0", port: 80, process: "node", loopback: false }, { proto: "tcp", address: "0.0.0.0", port: 22, process: null, loopback: false }, { proto: "tcp", address: "127.0.0.1", port: 18789, process: harness, loopback: true }],
    firewall: { ufw: { installed: false, active: null }, nftables: { installed: true, active: true }, iptables: { installed: true, active: null } },
  };
  const result = (atMs: number, trigger: "timer" | "owner") => ({
    startedAtMs: atMs - 21_000, finishedAtMs: atMs, trigger, facts,
    autoFix: autoFix ? { status: "applied", fixes: [{ package: "openssl", from: "3.0.2-0ubuntu1.18", to: "3.0.2-0ubuntu1.19" }], skipped: [], failures: [] } : { status: "off", fixes: [], skipped: [], failures: [] },
    gateway: { available: !hermes, stuck: false, logs: [], repair: null },
    cleanup: { freedBytes: 48 * MB, fileCount: 211 },
    review: aiReview ? { risk: attention ? "warning" : "ok", summary: attention ? "Two security updates are waiting. Nothing else stands out." : "Nothing on this box needs you.", recommendations: attention ? ["Install the waiting updates under Settings, Updates."] : [] } : null,
    ...(aiReview ? {} : { reviewUnavailable: "off" }),
  });
  let last = fresh ? null : result(now - 5 * HOUR, "timer");
  const scanStatus = () => {
    if (scan && Date.now() - scan.from > 7000) { scan = null; last = result(Date.now(), "owner"); }
    if (repair && Date.now() - repair.from > 9000) {
      repair = null;
      lastRepair = { atMs: Date.now(), trigger: "owner", healthyBefore: true, healthyAfter: true, steps: [{ id: "doctor", status: "ok" }, { id: "restartGateway", status: "ok" }, { id: "restartClawbox", status: "skipped" }] };
    }
    return { running: scan !== null, startedAtMs: scan?.from ?? null, autoFix, aiReview, aiReviewer: "clawbox-ai", repairRunning: repair !== null, repairAvailable: !hermes, last, lastRepair };
  };

  return async ({ method, url, body }) => {
    const path = url.pathname;
    if (path !== FOLDER && !path.startsWith(`${FOLDER}/`)) return null;
    if (path.startsWith(`${FOLDER}/memory`)) return null;
    if (state === "trouble") { await wait(500); return json({ error: "ClawKeep did not answer" }, 503); }
    const post = method === "POST";
    const target = copies.find((c) => c.name === body.name);
    switch (path.slice(FOLDER.length)) {
      case "": return json(status());
      case "/setup": if (method !== "GET") setupComplete = body.setupComplete === true; return json({ setupComplete });
      case "/snapshots": await wait(500); return json({ snapshots: copies });
      case "/snapshots/label": await wait(500); if (target) target.label = String(body.label ?? "").trim() || null; copies = [...copies]; return json({ ok: true });
      case "/snapshots/lock": await wait(400); if (target) target.locked = body.locked === true; copies = [...copies]; return json({ ok: true });
      case "/snapshots/delete":
        await wait(900);
        if (target?.locked) return json({ error: "That copy is protected." }, 409);
        copies = copies.filter((c) => c !== target);
        refused = false;
        return json({ ok: true });
      case "/schedule":
        if (method === "GET") return json({ schedule, nextRunAtMs: nextRun() });
        await wait(600);
        if (body.enabled === true && !schedule.enabled) armedAt = Date.now();
        schedule = { ...schedule, ...body } as typeof schedule;
        return json({ schedule, nextRunAtMs: nextRun(), scheduleArmedAtMs: armedAt });
      case "/backup": {
        if (!post) return json({ running: run !== null });
        if (run) return json({ error: "A backup is already running.", code: "already_running" }, 409);
        run = { from: Date.now(), label: typeof body.label === "string" ? body.label : null };
        if (refused) { await wait(4000); run = null; return json({ error: "The account is full.", code: "quota_full", exitCode: 2, refusal: refusal() }, 507); }
        await wait(RUN_MS);
        copies = [copy(Date.now(), 414 * MB, run.label?.trim() || null), ...copies];
        run = null;
        return json({ ok: true, exitCode: 0 });
      }
      case "/reset-state": run = null; return json({ ok: true });
      case "/restore": {
        await wait(5000);
        // The oldest copy was made with another password, so the question for it can be seen (it is "tomato").
        if (target?.locked && body.passphrase !== "tomato") return json({ error: "The password is not the one this copy was made with.", needsPassphrase: true, kind: body.passphrase ? "wrong_password" : "passphrase_missing" }, 422);
        return json({ ok: true, archive: String(body.name), archiveBytes: target?.size_bytes ?? 0, assets: [{ kind: "state", targetPath: `~/.${harness}`, backupPath: `~/.${harness}.before-restore`, bytesRestored: 402 * MB }, { kind: "files", targetPath: "~/files", backupPath: null, bytesRestored: 9 * MB }], restartErrors: [], restartPending: [], skippedMembers: [], skippedLinks: [], skippedLinkCount: 0 });
      }
      case "/pair/start": await wait(700); pairing = Date.now(); return json({ user_code: "KQ7D-M4XW", verification_url: "https://openclawhardware.dev/pair", interval: 2, code_length: 8 });
      case "/pair/poll": {
        const since = Date.now() - (pairing ?? Date.now());
        if (since < 9000) return json({ status: "pending" });
        if (since < 13_000) return json({ status: "configuring" });
        paired = true; pairing = null;
        return json({ status: "complete" });
      }
      case "/unpair": await wait(700); paired = false; copies = []; password = null; return json({ ok: true });
      case "/encryption":
        if (!post) return json({ configured: password !== null });
        await wait(500);
        password = String(body.passphrase ?? "");
        return json({ ok: true });
      case "/security-scan":
        if (method === "GET") return json(scanStatus());
        if (method === "PUT" || method === "PATCH") {
          if (typeof body.autoFix === "boolean") autoFix = body.autoFix;
          if (typeof body.aiReview === "boolean") aiReview = body.aiReview;
          return json({ autoFix, aiReview });
        }
        await wait(300);
        if (body.action === "repair") { repair = { from: Date.now() }; return json({ started: true, running: true }, 202); }
        scan = { from: Date.now() };
        return json({ started: true, running: true, startedAtMs: scan.from }, 202);
      default: return json({ error: "Not found" }, 404);
    }
  };
}
