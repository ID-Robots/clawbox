"use client";

/**
 * Settings → Coding Agent → Machines (TASK-3655): where a team's workers and
 * reviewers may run besides this box — an SSH host the owner already has, or
 * an AWS EC2 instance the box starts when a task needs one — and the monthly
 * cloud budget those instances are counted against.
 *
 * Its own card and its own routes (src/app/setup-api/coding-agent/machines/),
 * like the secrets card beside it: the panel serialises its setting writes
 * through one chain, and a list with its own add, test and remove does not
 * belong in that chain. The panel's per-role placement selects need the
 * machines' NAMES, which this card hands up through `onMachines`.
 *
 * SECRETS: the private key and the AWS keys go to the box once, in the save,
 * and are cleared from their fields the moment the save answers. Nothing the
 * routes answer carries them (a machine says `hasKey` at most), so nothing can
 * render them back. The host key is PUBLIC: adding an SSH host is two steps —
 * read the key the host presents, show its fingerprint, and only Confirm
 * saves, pinned to that key.
 *
 * A route that answers 404 (an older server) or 403 (not the owner) draws no
 * card at all: there is nothing this session could do with it.
 *
 * OFF (the owner's Remote machines switch, off by default): the card is the
 * switch the panel hands in and one line on what it does. Its one read is
 * refused before any file is read — 409 for the owner, 403 for anyone else,
 * who then gets no card, as when it is on.
 */

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { DEFAULT_EC2_USER, EC2_DEFAULTS, MAX_MACHINES, type MachineTest, type MachineTestFailure, type MachineView } from "@/lib/coding-machines-shape";
import type { CloudBudgetStatus, CloudPrices } from "@/lib/coding-machines-budget";
import { timeAgo } from "./clawkeep-ui";
import { Bar, Button, Buttons, Field, Fold, Note, Pad, Row, Tag } from "./kit";

const BASE = "/setup-api/coding-agent/machines";
/** How often the open card reads the budget again: an EC2 instance's spend moves while it runs. */
const BUDGET_REFRESH_MS = 60_000;

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** POST /machines/probe's answer: the key the host presents, never saved by the probe. */
interface HostKeyProbe {
  host: string;
  port: number;
  keyType: string;
  hostKey: string;
  fingerprint: string;
}

/** Why a test did not pass, in the owner's language. */
const FAILURE_KEY: Record<MachineTestFailure, string> = {
  host_key_changed: "codingAgent.machines.failure.hostKeyChanged",
  auth: "codingAgent.machines.failure.auth",
  unreachable: "codingAgent.machines.failure.unreachable",
  timeout: "codingAgent.machines.failure.timeout",
  no_key: "codingAgent.machines.failure.noKey",
  missing_tools: "codingAgent.machines.failure.missingTools",
  low_disk: "codingAgent.machines.failure.lowDisk",
  install_failed: "codingAgent.machines.failure.installFailed",
  ec2_not_ready: "codingAgent.machines.failure.ec2NotReady",
  no_proc: "codingAgent.machines.failure.noProc",
  failed: "codingAgent.machines.failure.failed",
};

/** Refusals this card can say in the owner's language; any other is the route's own sentence. */
const REFUSAL_KEY: Record<string, string> = {
  busy: "codingAgent.machines.error.busy",
  host_key_mismatch: "codingAgent.machines.error.hostKeyMismatch",
  name_taken: "codingAgent.machines.error.nameTaken",
  unreachable: "codingAgent.machines.error.unreachable",
};

/**
 * An EC2 machine's test is no SSH session: it checks the AWS keys and dry-runs
 * the launch settings (coding-machines-ec2.ts ec2Test), so the same codes mean
 * other things there. A code not here reads as for an SSH host.
 */
const EC2_FAILURE_KEY: Partial<Record<MachineTestFailure, string>> = {
  auth: "codingAgent.machines.failure.ec2Auth",
  unreachable: "codingAgent.machines.failure.ec2Unreachable",
  timeout: "codingAgent.machines.failure.ec2Unreachable",
  no_key: "codingAgent.machines.failure.ec2NoKey",
  failed: "codingAgent.machines.failure.ec2Launch",
};

export function machineFailureText(t: Translate, test: Pick<MachineTest, "failure" | "git" | "node" | "claude">, kind: MachineView["kind"] = "ssh"): string {
  const code = test.failure ?? "failed";
  const ec2Key = kind === "ec2" ? EC2_FAILURE_KEY[code] : undefined;
  if (ec2Key) return t(ec2Key);
  if (code === "missing_tools") {
    const tools = [!test.git && "git", !test.node && "node", !test.claude && "Claude Code"].filter(Boolean).join(", ");
    return t(FAILURE_KEY.missing_tools, { tools });
  }
  return t(FAILURE_KEY[code] ?? FAILURE_KEY.failed);
}

/** What a test that just finished found, in a sentence or three. */
function testOutcome(t: Translate, test: MachineTest, kind: MachineView["kind"]): string {
  if (!test.ok) return t("codingAgent.machines.testFailedNow", { reason: machineFailureText(t, test, kind) });
  if (kind === "ec2") return t("codingAgent.machines.testReadyEc2");
  return [
    t("codingAgent.machines.testReady"),
    test.diskFreeMb !== null ? t("codingAgent.machines.testDisk", { gb: (test.diskFreeMb / 1024).toFixed(1) }) : null,
    test.installedClaude ? t("codingAgent.machines.testInstalled") : null,
  ].filter(Boolean).join(" ");
}

async function call(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
  const res = await fetch(url, { cache: "no-store", ...init });
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  return { ok: res.ok, status: res.status, data: data && typeof data === "object" ? data : null };
}

const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** The rows this card can draw; one in no shape it knows is left out rather than taking the page down. */
function viewsOf(raw: unknown): MachineView[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((m): m is MachineView => {
    if (!m || typeof m !== "object" || typeof (m as MachineView).id !== "string" || typeof (m as MachineView).name !== "string") return false;
    const v = m as MachineView;
    if (v.kind === "ssh") return typeof v.host === "string" && typeof v.fingerprint === "string";
    return v.kind === "ec2" && typeof v.region === "string" && Array.isArray(v.instanceTypes);
  });
}

function isBudget(raw: unknown): raw is CloudBudgetStatus {
  return Boolean(raw) && typeof raw === "object" && typeof (raw as CloudBudgetStatus).capEur === "number" && typeof (raw as CloudBudgetStatus).spentEur === "number";
}

function isPrices(raw: unknown): raw is CloudPrices {
  return Boolean(raw) && typeof raw === "object" && typeof (raw as CloudPrices).instanceHourEur === "object" && typeof (raw as CloudPrices).ebsGbMonthEur === "number";
}

/** A sum of euros in the owner's locale: "€12.30", "12,30 €". */
export function eur(locale: string, n: number): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: "EUR" }).format(n);
  } catch {
    return `€${n.toFixed(2)}`;
  }
}

/** A typed number, or undefined for an empty field (the route's default). */
const numberOrDefault = (raw: string): number | undefined => (raw.trim() ? Number(raw.trim()) : undefined);

// A pasted key is many lines, so it needs a textarea, which has no
// `type="password"`: the same discs, where the browser draws them.
const MASKED: CSSProperties = { WebkitTextSecurity: "disc" } as CSSProperties;

const EMPTY_SSH = { name: "", host: "", port: "", user: "", privateKey: "" };
const EMPTY_EC2 = {
  name: "",
  region: "",
  types: "",
  image: "",
  user: DEFAULT_EC2_USER,
  subnet: "",
  securityGroup: "",
  idle: String(EC2_DEFAULTS.idleMinutes),
  ttl: String(EC2_DEFAULTS.ttlHours),
  accessKeyId: "",
  secretAccessKey: "",
};

interface PriceRow {
  type: string;
  price: string;
}

export default function CodingAgentMachinesCard({ onMachines, enabled = true, toggle, refused, fold }: { /** Whether it is open, where the page around it decides. */ fold?: { open: boolean; onToggle: (open: boolean) => void }; onMachines?: (names: string[]) => void; enabled?: boolean; toggle?: ReactNode; /** What the box said to the switch, where it refused. */ refused?: ReactNode }) {
  const { t, locale } = useT();
  const [machines, setMachines] = useState<MachineView[]>([]);
  const [budget, setBudget] = useState<CloudBudgetStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [confirming, setConfirming] = useState<string | null>(null);
  /** The machine whose removal the box refused for the work it keeps (`kept` names it): the next confirm discards that work, and no other. */
  const [keptAsk, setKeptAsk] = useState<{ id: string; text: string; kept: string } | null>(null);
  const [form, setForm] = useState<"ssh" | "ec2" | null>(null);
  const [ssh, setSsh] = useState(EMPTY_SSH);
  const [probe, setProbe] = useState<HostKeyProbe | null>(null);
  const [ec2, setEc2] = useState(EMPTY_EC2);
  const [capDraft, setCapDraft] = useState("");
  const [priceRows, setPriceRows] = useState<PriceRow[]>([]);
  const [ebsDraft, setEbsDraft] = useState("");
  // The stored price table reached the drafts: until it has, "Save prices" would replace it with an empty one.
  const [pricesLoaded, setPricesLoaded] = useState(false);
  // The same, for applyBudget's stable callback.
  const pricesLoadedRef = useRef(false);
  // Counted up by every budget save: a read that began before one answers with figures the save replaced.
  const budgetSaves = useRef(0);
  // Counted up by every list read: one that answers after a newer one began never puts its older list back.
  const listReads = useRef(0);

  /**
   * The figures, and the drafts the owner edits: both on the first read
   * ("all"), only the one a save answered ("cap", "prices") — an unsaved edit
   * of the other stays. The price drafts also take the first price table that
   * arrives at all: a first read that could not get it is made good by a later one.
   */
  const applyBudget = useCallback((next: unknown, prices: unknown, drafts: "all" | "cap" | "prices" | "none") => {
    if (isBudget(next)) {
      setBudget(next);
      if (drafts === "all" || drafts === "cap") setCapDraft(String(next.capEur));
    }
    if (isPrices(prices) && (drafts === "all" || drafts === "prices" || !pricesLoadedRef.current)) {
      setPriceRows(Object.entries(prices.instanceHourEur).map(([type, price]) => ({ type, price: String(price) })));
      setEbsDraft(String(prices.ebsGbMonthEur));
      setPricesLoaded(true);
      pricesLoadedRef.current = true;
    }
  }, []);

  /** Whether the list was read. */
  const load = useCallback(async (drafts: boolean): Promise<boolean> => {
    const saves = budgetSaves.current;
    const read = ++listReads.current;
    try {
      const [list, money] = await Promise.all([call(BASE), call(`${BASE}/budget`).catch(() => null)]);
      if (list.status === 404 || list.status === 403) {
        setHidden(true);
        return false;
      }
      if (!list.ok || !list.data) throw new Error(`HTTP ${list.status}`);
      if (read === listReads.current) setMachines(viewsOf(list.data.machines));
      // A budget save answered meanwhile: its figures stand.
      if (saves === budgetSaves.current) {
        if (money?.ok && money.data) applyBudget(money.data.budget, money.data.prices, drafts ? "all" : "none");
        else applyBudget(list.data.budget, null, drafts ? "all" : "none");
      }
      setLoaded(true);
      return true;
    } catch {
      // What the card last knew stays: an empty list would invite the owner to
      // add a machine that is already there.
      setError(t("codingAgent.machines.loadFailed"));
      return false;
    }
  }, [applyBudget, t]);

  // The first read, a microtask after mount (or once switched on): never a state change in the effect's own body.
  useEffect(() => {
    let live = true;
    void Promise.resolve().then(() => {
      if (!live) return;
      if (enabled) void load(true);
      else void call(BASE).then((r) => { if (live && (r.status === 403 || r.status === 404)) setHidden(true); }, () => {});
    });
    return () => { live = false; };
  }, [load, enabled]);

  // The spend moves while the card is open (an EC2 instance running): the
  // figures are read again every minute — never the cap or price drafts, but
  // for a price table the first read could not get.
  useEffect(() => {
    if (!enabled || !loaded) return;
    let live = true;
    const timer = setInterval(() => {
      const saves = budgetSaves.current;
      void call(`${BASE}/budget`).then((r) => { if (live && saves === budgetSaves.current && r.ok && r.data) applyBudget(r.data.budget, r.data.prices, "none"); }, () => {});
    }, BUDGET_REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [enabled, loaded, applyBudget]);

  // The panel's placement selects offer each machine by name.
  useEffect(() => {
    if (loaded) onMachines?.(machines.map((m) => m.name));
  }, [loaded, machines, onMachines]);

  const refusal = (data: Record<string, unknown> | null): string => {
    const kind = typeof data?.kind === "string" ? data.kind : "";
    if (REFUSAL_KEY[kind]) return t(REFUSAL_KEY[kind]);
    return typeof data?.error === "string" && data.error ? data.error : t("codingAgent.machines.failed");
  };

  /** One write: the spinner, the refusal, and nothing else — each caller says what a success means. */
  const run = async (which: string, url: string, init: RequestInit, onRefused?: (data: Record<string, unknown> | null, text: string) => void): Promise<Record<string, unknown> | null> => {
    setBusy(which);
    setError(null);
    setNotice(null);
    try {
      const r = await call(url, init);
      if (!r.ok) {
        setError(refusal(r.data));
        if (r.data?.kind === "host_key_mismatch") setProbe(null);
        onRefused?.(r.data, refusal(r.data));
        return null;
      }
      return r.data ?? {};
    } catch {
      setError(t("codingAgent.machines.failed"));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const closeForm = () => {
    setForm(null);
    setSsh(EMPTY_SSH);
    setEc2(EMPTY_EC2);
    setProbe(null);
  };

  const openForm = (kind: "ssh" | "ec2") => {
    closeForm();
    setError(null);
    setNotice(null);
    setForm(kind);
  };

  const sshPort = (): number | undefined => numberOrDefault(ssh.port);

  /** Step one: read the key the host presents. Saves nothing. */
  const readHostKey = async () => {
    if (!ssh.name.trim() || !ssh.host.trim() || !ssh.user.trim() || !ssh.privateKey.trim()) {
      setError(t("codingAgent.machines.needAll"));
      return;
    }
    const data = await run("probe", `${BASE}/probe`, post({ host: ssh.host.trim(), port: sshPort() }));
    if (data && typeof data.fingerprint === "string" && typeof data.hostKey === "string") setProbe(data as unknown as HostKeyProbe);
  };

  /** Step two: the owner compared the fingerprint — save, pinned to that key. */
  const confirmSsh = async () => {
    if (!probe) return;
    const name = ssh.name.trim().toLowerCase();
    const data = await run("saveSsh", BASE, post({
      kind: "ssh",
      name,
      host: probe.host,
      port: probe.port,
      user: ssh.user.trim(),
      privateKey: ssh.privateKey,
      hostKey: probe.hostKey,
    }));
    if (!data) return;
    // Cleared at once — the key, and the form it was typed into.
    closeForm();
    setNotice(t("codingAgent.machines.saved", { name }));
    await load(false);
  };

  const saveEc2 = async () => {
    const name = ec2.name.trim().toLowerCase();
    const image = ec2.image.trim();
    const data = await run("saveEc2", BASE, post({
      kind: "ec2",
      name,
      region: ec2.region.trim(),
      instanceTypes: ec2.types.split(/[\s,]+/).filter(Boolean),
      ...(image.startsWith("ami-") ? { ami: image } : image ? { launchTemplate: image } : {}),
      ...(ec2.user.trim() ? { user: ec2.user.trim() } : {}),
      ...(ec2.subnet.trim() ? { subnetId: ec2.subnet.trim() } : {}),
      ...(ec2.securityGroup.trim() ? { securityGroupId: ec2.securityGroup.trim() } : {}),
      idleMinutes: numberOrDefault(ec2.idle),
      ttlHours: numberOrDefault(ec2.ttl),
      accessKeyId: ec2.accessKeyId.trim(),
      secretAccessKey: ec2.secretAccessKey.trim(),
    }));
    if (!data) return;
    closeForm();
    setNotice(t("codingAgent.machines.saved", { name }));
    await load(false);
  };

  const test = async (m: MachineView) => {
    const data = await run(`test:${m.id}`, `${BASE}/test`, post({ id: m.id }));
    if (!data) return;
    const outcome = data.test as MachineTest | undefined;
    if (outcome && typeof outcome.ok === "boolean") {
      setResults((r) => ({ ...r, [m.id]: { ok: outcome.ok, text: testOutcome(t, outcome, m.kind) } }));
    }
    const view = data.machine as MachineView | null | undefined;
    if (view && view.id === m.id) setMachines((list) => list.map((x) => (x.id === m.id ? view : x)));
  };

  const remove = async (m: MachineView) => {
    setConfirming(null);
    setKeptAsk(null);
    // Work kept on its instance: the box says so, and Remove asks once more — that second confirm discards it.
    const data = await run(`remove:${m.id}`, `${BASE}?id=${encodeURIComponent(m.id)}${keptAsk?.id === m.id ? `&discardKept=${encodeURIComponent(keptAsk.kept)}` : ""}`, { method: "DELETE" }, (refused, text) => {
      if (refused?.kind !== "kept_work" || typeof refused.kept !== "string") return;
      setConfirming(m.id);
      // Said in the confirm itself: the card's error is cleared by any other action while the discard stays armed.
      setKeptAsk({ id: m.id, text, kept: refused.kept });
      setError(null);
    });
    if (!data) return;
    setResults((r) => {
      const next = { ...r };
      delete next[m.id];
      return next;
    });
    // An EC2 machine's instances nobody could end: the owner's to end, said as the server words it.
    const warning = typeof data.warning === "string" ? data.warning : null;
    if (warning) setError(warning);
    else setNotice(t("codingAgent.machines.removed", { name: m.name }));
    // A list read that fails after it says so without hiding that warning: both stay.
    if (!(await load(false)) && warning) setError(`${warning} ${t("codingAgent.machines.loadFailed")}`);
  };

  const saveCap = async () => {
    const data = await run("cap", `${BASE}/budget`, post({ capEur: Number(capDraft.trim()) }));
    if (!data) return;
    budgetSaves.current += 1;
    applyBudget(data.budget, data.prices, "cap");
    setNotice(t("codingAgent.machines.budget.saved"));
  };

  const savePrices = async () => {
    const instanceHourEur: Record<string, number> = {};
    for (const row of priceRows) if (row.type.trim()) instanceHourEur[row.type.trim()] = Number(row.price.trim());
    const data = await run("prices", `${BASE}/budget`, post({ prices: { instanceHourEur, ebsGbMonthEur: Number(ebsDraft.trim()) } }));
    if (!data) return;
    budgetSaves.current += 1;
    applyBudget(data.budget, data.prices, "prices");
    setNotice(t("codingAgent.machines.budget.saved"));
  };

  if (hidden) return null;

  const locked = !loaded || busy !== null;
  const full = machines.length >= MAX_MACHINES;
  const capShare = budget && budget.capEur > 0 ? Math.min(1, budget.spentEur / budget.capEur) : budget?.level === "capped" ? 1 : 0;
  const plain = { spellCheck: false, autoCapitalize: "none", autoCorrect: "off" } as const;
  const cancel = <Button small kind="quiet" onClick={closeForm} disabled={busy !== null} testId="coding-agent-machine-cancel">{t("codingAgent.machines.cancel")}</Button>;

  /** One machine: what it is, where, the pinned key, how its last test went, and what may be done with it. */
  const machine = (m: MachineView) => {
    const result = results[m.id];
    const asking = confirming === m.id;
    return (
      <div key={m.id} data-testid="coding-agent-machine-row" data-name={m.name} data-kind={m.kind} data-busy={m.busy || undefined}>
        <Row
          icon={m.kind === "ssh" ? "dns" : "cloud"} wrap
          label={<span className="co-from"><span className="k-mono">{m.name}</span><Tag>{t(m.kind === "ssh" ? "codingAgent.machines.kindSsh" : "codingAgent.machines.kindEc2")}</Tag>{m.busy && <span data-testid="coding-agent-machine-busy"><Tag tone="warn">{t("codingAgent.machines.busy")}</Tag></span>}</span>}
          help={
            <>
              <span className="k-mono co-line2" data-testid="coding-agent-machine-where">{m.kind === "ssh" ? `${m.user}@${m.host}:${m.port}` : `${m.region} · ${m.instanceTypes.join(", ")}`}</span>
              {m.kind === "ssh" && <span className="co-line2 co-break" data-testid="coding-agent-machine-fingerprint">{t("codingAgent.machines.hostKeyLabel")} <span className="k-mono">{m.fingerprint}</span></span>}
              {m.kind === "ec2" && <span className="co-line2">{t("codingAgent.machines.ec2Life", { idle: m.idleMinutes, ttl: m.ttlHours })}</span>}
              <span className={`co-line2${m.lastTest && !m.lastTest.ok ? " co-warn" : ""}`} data-testid="coding-agent-machine-last-test" data-ok={m.lastTest ? String(m.lastTest.ok) : undefined}>
                {!m.lastTest
                  ? t("codingAgent.machines.neverTested")
                  : m.lastTest.ok
                    ? t("codingAgent.machines.testedOk", { when: timeAgo(m.lastTest.at, t) })
                    : t("codingAgent.machines.testedFailed", { when: timeAgo(m.lastTest.at, t), reason: machineFailureText(t, m.lastTest, m.kind) })}
              </span>
              {!m.hasKey && <span className="co-line2 co-warn" data-testid="coding-agent-machine-no-key">{t("codingAgent.machines.noKey")}</span>}
            </>
          }
        >
          <Button small onClick={() => void test(m)} busy={busy === `test:${m.id}`} disabled={locked} aria-label={t("codingAgent.machines.testOne", { name: m.name })} testId="coding-agent-machine-test">{busy === `test:${m.id}` ? t("codingAgent.machines.testing") : t("codingAgent.machines.test")}</Button>
          <Button small kind="quiet" onClick={() => { setConfirming(asking ? null : m.id); setKeptAsk(null); }} disabled={locked} aria-label={t("codingAgent.machines.removeOne", { name: m.name })} aria-expanded={asking} testId="coding-agent-machine-remove">{t("codingAgent.machines.remove")}</Button>
        </Row>
        {result && (
          <Pad><div data-testid="coding-agent-machine-test-result" data-ok={String(result.ok)}><Note tone={result.ok ? "good" : "warn"}>{result.text}</Note></div></Pad>
        )}
        {/* Remove asks first: the stored keys go with the machine. */}
        {asking && (
          <Pad>
            <div className="co-fold" data-testid="coding-agent-machine-remove-ask">
              <p>{t("codingAgent.machines.removeAsk", { name: m.name })}</p>
              {keptAsk?.id === m.id && <Note tone="bad" testId="coding-agent-machine-remove-kept">{keptAsk.text}</Note>}
              <Buttons>
                <Button small kind="danger" onClick={() => void remove(m)} disabled={busy !== null} testId="coding-agent-machine-remove-confirm">{t("codingAgent.machines.removeConfirm")}</Button>
                <Button small kind="quiet" onClick={() => { setConfirming(null); setKeptAsk(null); }} testId="coding-agent-machine-remove-cancel">{t("codingAgent.machines.cancel")}</Button>
              </Buttons>
            </div>
          </Pad>
        )}
      </div>
    );
  };

  /** The host key as the machine presents it: the owner compares it, and only then is anything saved. */
  const sshForm = (
    <div className="co-fold" data-testid="coding-agent-machine-ssh-form">
      <h4 className="co-sub">{t("codingAgent.machines.addSsh")}</h4>
      <div className="co-grid2">
        <Field label={t("codingAgent.machines.name")} value={ssh.name} {...plain} placeholder={t("codingAgent.machines.namePlaceholder")} disabled={busy !== null} onChange={(e) => setSsh((s) => ({ ...s, name: e.target.value }))} testId="coding-agent-machine-ssh-name" />
        <Field label={t("codingAgent.machines.user")} value={ssh.user} {...plain} disabled={busy !== null} onChange={(e) => setSsh((s) => ({ ...s, user: e.target.value }))} testId="coding-agent-machine-ssh-user" />
        {/* A new host or port is another key: the one read is dropped. */}
        <Field label={t("codingAgent.machines.host")} value={ssh.host} {...plain} placeholder={t("codingAgent.machines.hostPlaceholder")} disabled={busy !== null} onChange={(e) => { setProbe(null); setSsh((s) => ({ ...s, host: e.target.value })); }} testId="coding-agent-machine-ssh-host" />
        <Field label={t("codingAgent.machines.port")} type="number" inputMode="numeric" min={1} max={65535} value={ssh.port} placeholder="22" disabled={busy !== null} onChange={(e) => { setProbe(null); setSsh((s) => ({ ...s, port: e.target.value })); }} testId="coding-agent-machine-ssh-port" />
      </div>
      <label className="k-field co-wide">
        <span className="k-field-label">{t("codingAgent.machines.privateKey")}</span>
        <span className="k-box"><textarea
          className="k-mono" value={ssh.privateKey} rows={3} {...plain} autoComplete="off" placeholder={t("codingAgent.machines.privateKeyPlaceholder")} disabled={busy !== null} style={MASKED}
          onChange={(e) => setSsh((s) => ({ ...s, privateKey: e.target.value }))} data-testid="coding-agent-machine-key"
        /></span>
      </label>
      {probe ? (
        <div className="co-wide" data-testid="coding-agent-machine-probe-result">
          <Note tone="warn" icon="fingerprint" title={t("codingAgent.machines.probeShown", { host: probe.host, port: probe.port, type: probe.keyType })} action={
            <>
              <Button small onClick={() => void confirmSsh()} busy={busy === "saveSsh"} disabled={busy !== null} testId="coding-agent-machine-confirm">{busy === "saveSsh" ? t("codingAgent.machines.saving") : t("codingAgent.machines.confirmSave")}</Button>
              {cancel}
            </>
          }>
            <p className="k-mono co-break" data-testid="coding-agent-machine-probe-fingerprint">{probe.fingerprint}</p>
            <p className="k-small">{t("codingAgent.machines.probeHow")}</p>
          </Note>
        </div>
      ) : (
        <Buttons>
          <Button small onClick={() => void readHostKey()} busy={busy === "probe"} disabled={busy !== null} testId="coding-agent-machine-probe">{busy === "probe" ? t("codingAgent.machines.probing") : t("codingAgent.machines.probe")}</Button>
          {cancel}
        </Buttons>
      )}
    </div>
  );

  const ec2Form = (
    <div className="co-fold" data-testid="coding-agent-machine-ec2-form">
      <h4 className="co-sub">{t("codingAgent.machines.addEc2")}</h4>
      <p className="k-small">{t("codingAgent.machines.ec2Note")}</p>
      <div className="co-grid2">
        {([
          ["name", "codingAgent.machines.name", "codingAgent.machines.namePlaceholder"],
          ["region", "codingAgent.machines.region", "codingAgent.machines.regionPlaceholder"],
          ["types", "codingAgent.machines.instanceTypes", "codingAgent.machines.instanceTypesPlaceholder"],
          ["image", "codingAgent.machines.image", "codingAgent.machines.imagePlaceholder"],
          ["user", "codingAgent.machines.user", null],
          ["subnet", "codingAgent.machines.subnet", null],
          ["securityGroup", "codingAgent.machines.securityGroup", null],
        ] as const).map(([key, labelKey, placeholderKey]) => (
          <Field key={key} label={t(labelKey)} value={ec2[key]} {...plain} placeholder={placeholderKey ? t(placeholderKey) : undefined} disabled={busy !== null} onChange={(e) => setEc2((s) => ({ ...s, [key]: e.target.value }))} testId={`coding-agent-machine-ec2-${key}`} />
        ))}
        <Field label={t("codingAgent.machines.idleMinutes")} type="number" inputMode="numeric" min={5} max={1440} value={ec2.idle} disabled={busy !== null} onChange={(e) => setEc2((s) => ({ ...s, idle: e.target.value }))} testId="coding-agent-machine-ec2-idle" />
        <Field label={t("codingAgent.machines.ttlHours")} type="number" inputMode="numeric" min={1} max={72} value={ec2.ttl} disabled={busy !== null} onChange={(e) => setEc2((s) => ({ ...s, ttl: e.target.value }))} testId="coding-agent-machine-ec2-ttl" />
        <Field label={t("codingAgent.machines.accessKeyId")} value={ec2.accessKeyId} {...plain} autoCapitalize="characters" autoComplete="off" disabled={busy !== null} onChange={(e) => setEc2((s) => ({ ...s, accessKeyId: e.target.value }))} testId="coding-agent-machine-ec2-key-id" />
        <Field label={t("codingAgent.machines.secretAccessKey")} type="password" value={ec2.secretAccessKey} spellCheck={false} autoComplete="new-password" disabled={busy !== null} onChange={(e) => setEc2((s) => ({ ...s, secretAccessKey: e.target.value }))} testId="coding-agent-machine-ec2-secret" />
      </div>
      <Buttons>
        <Button small onClick={() => void saveEc2()} busy={busy === "saveEc2"} disabled={busy !== null} testId="coding-agent-machine-ec2-save">{busy === "saveEc2" ? t("codingAgent.machines.saving") : t("codingAgent.machines.saveEc2")}</Button>
        {cancel}
      </Buttons>
    </div>
  );

  /** This month against the cap: warned at 80%, nothing new starts at 100%. Only EC2 counts: an SSH host costs nothing. */
  const money = budget && (
    <div className="co-add" data-testid="coding-agent-machines-budget" data-level={budget.level}>
      <h4 className="co-sub">{t("codingAgent.machines.budget.title")} <span className="k-small">{budget.month}</span></h4>
      <span className="co-figures">
        <span data-testid="coding-agent-machines-budget-spent">{t("codingAgent.machines.budget.spent", { eur: eur(locale, budget.spentEur) })}</span>
        <span data-testid="coding-agent-machines-budget-left">{t("codingAgent.machines.budget.left", { eur: eur(locale, budget.leftEur) })}</span>
        <span data-testid="coding-agent-machines-budget-forecast">{t("codingAgent.machines.budget.forecast", { eur: eur(locale, budget.forecastEur) })}</span>
      </span>
      <div className="co-wide"><Bar percent={Math.round(capShare * 100)} tone={budget.level === "capped" ? "bad" : budget.level === "warn" ? "warn" : undefined} /></div>
      {budget.unreadable ? <Note tone="bad" live={false} testId="coding-agent-machines-budget-unreadable">{t("codingAgent.machines.budget.unreadable")}</Note>
        : budget.level === "capped" ? <Note tone="bad" live={false} testId="coding-agent-machines-budget-capped">{t("codingAgent.machines.budget.capped")}</Note>
          : budget.level === "warn" ? <Note tone="warn" live={false} testId="coding-agent-machines-budget-warn">{t("codingAgent.machines.budget.warn")}</Note> : null}
      <div className="co-grid2">
        <Field label={t("codingAgent.machines.budget.cap")} type="number" inputMode="decimal" min={0} step={1} value={capDraft} disabled={locked} onChange={(e) => setCapDraft(e.target.value)} testId="coding-agent-machines-budget-cap" />
        <Buttons><Button onClick={() => void saveCap()} busy={busy === "cap"} disabled={locked || !capDraft.trim()} testId="coding-agent-machines-budget-cap-save">{t("codingAgent.machines.budget.save")}</Button></Buttons>
      </div>
      <p className="k-small" data-testid="coding-agent-machines-budget-ssh-free">{t("codingAgent.machines.budget.sshFree")}</p>
      {/* The price table: shut, because it is set once, and a type left out of it is never started. */}
      <div className="co-wide">
        <Fold plain keep title={t("codingAgent.machines.budget.prices")} testId="coding-agent-machines-prices">
          <div className="co-fold">
            <p className="k-small">{t("codingAgent.machines.budget.pricesHint")}</p>
            {priceRows.map((row, i) => (
              <div key={i} className="co-price" data-testid="coding-agent-machines-price-row">
                <Field quiet label={t("codingAgent.machines.budget.type")} value={row.type} {...plain} disabled={locked} onChange={(e) => setPriceRows((rows) => rows.map((r, j) => (j === i ? { ...r, type: e.target.value } : r)))} testId="coding-agent-machines-price-type" />
                <Field quiet label={t("codingAgent.machines.budget.hourPrice")} type="number" inputMode="decimal" min={0} step={0.001} value={row.price} disabled={locked} onChange={(e) => setPriceRows((rows) => rows.map((r, j) => (j === i ? { ...r, price: e.target.value } : r)))} testId="coding-agent-machines-price-value" />
                <Button kind="quiet" only icon="close" onClick={() => setPriceRows((rows) => rows.filter((_, j) => j !== i))} disabled={locked} aria-label={t("codingAgent.machines.budget.removeType", { type: row.type })} testId="coding-agent-machines-price-remove" />
              </div>
            ))}
            <Button small kind="quiet" icon="add" onClick={() => setPriceRows((rows) => [...rows, { type: "", price: "" }])} disabled={locked} testId="coding-agent-machines-price-add">{t("codingAgent.machines.budget.addType")}</Button>
            <div className="co-grid2">
              <Field label={t("codingAgent.machines.budget.ebs")} type="number" inputMode="decimal" min={0} step={0.001} value={ebsDraft} disabled={locked} onChange={(e) => setEbsDraft(e.target.value)} testId="coding-agent-machines-ebs" />
              <Buttons><Button onClick={() => void savePrices()} busy={busy === "prices"} disabled={locked || !pricesLoaded} testId="coding-agent-machines-prices-save">{t("codingAgent.machines.budget.savePrices")}</Button></Buttons>
            </div>
          </div>
        </Fold>
      </div>
    </div>
  );

  // Kept mounted while shut: the placement selects need the machines' names (`onMachines`).
  return (
    <Fold {...fold} keep icon="dns" title={t("codingAgent.machines.title")} testId="coding-agent-machines-card" buttonTestId="coding-agent-settings-machines"
      about={enabled ? <span data-testid="coding-agent-machines-count">{t("codingAgent.machines.count", { n: machines.length, max: MAX_MACHINES })}</span> : t("set.off")}>
      <div className="co-block">
        <Row label={t("codingAgent.machines.title")} help={enabled ? t("codingAgent.machines.hint") : <span data-testid="coding-agent-machines-off">{t("codingAgent.machines.off")}</span>}>{toggle}</Row>
        {refused}
        {enabled && machines.map(machine)}
        {enabled && (
          <Pad>
            <div className="co-fold">
              {loaded && machines.length === 0 && <p className="k-small" data-testid="coding-agent-machines-empty">{t("codingAgent.machines.empty")}</p>}
              {/* The first read failed: the card stays locked (never an empty list), and is read again on the owner's click. */}
              {error && <Note tone="bad" testId="coding-agent-machines-error" action={loaded ? undefined : <Button small icon="refresh" onClick={() => { setError(null); void load(true); }} testId="coding-agent-machines-retry">{t("retry")}</Button>}>{error}</Note>}
              {notice && <Note tone="good" testId="coding-agent-machines-notice">{notice}</Note>}
              {/* Adding one: an SSH host in two steps, or an EC2 machine. */}
              {form === null && (
                <Buttons>
                  <Button small icon="dns" onClick={() => openForm("ssh")} disabled={locked || full} testId="coding-agent-machines-add-ssh">{t("codingAgent.machines.addSsh")}</Button>
                  <Button small icon="cloud" onClick={() => openForm("ec2")} disabled={locked || full} testId="coding-agent-machines-add-ec2">{t("codingAgent.machines.addEc2")}</Button>
                </Buttons>
              )}
              {form === null && full && <p className="k-small" data-testid="coding-agent-machines-full">{t("codingAgent.machines.full", { max: MAX_MACHINES })}</p>}
              {form === "ssh" && sshForm}
              {form === "ec2" && ec2Form}
              {money}
            </div>
          </Pad>
        )}
      </div>
    </Fold>
  );
}
