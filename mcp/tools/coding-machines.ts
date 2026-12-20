/**
 * The coding agent's Machines as tools (TASK-3655): list, add, remove and test
 * the SSH hosts and EC2 configurations a coding team's workers and reviewers
 * may run on, through /setup-api/coding-agent/machines
 * (src/lib/coding-machines.ts).
 *
 * Adding an SSH host takes TWO calls, on purpose: the first reads the host's
 * key and answers its fingerprint, saving nothing; the user compares it with
 * their machine's own; the second call repeats the fingerprint as `host_key`
 * and only then is anything saved — pinned to that key for good.
 *
 * No tool answer carries a private key or an AWS secret: the routes never send
 * one back, and nothing here repeats what the caller passed in.
 */
import { api, apiGet, apiPost } from "../lib/api";
import { ToolError, type ErrorRule } from "../lib/errors";
import { text, type Registrar } from "../lib/register";
import { z } from "zod";
import { zEnumOf, zOptText, zText } from "../lib/schema";
import type { McpContext } from "../lib/context";
import {
  EC2_DEFAULTS,
  EC2_LIMITS,
  MACHINE_KINDS,
  MACHINE_TEST_FAILURES,
  MAX_INSTANCE_TYPES,
  MAX_MACHINES,
  MAX_TEXT,
  type MachineTest,
  type MachineView,
} from "../../src/lib/coding-machines-shape";
import { MACHINES_OFF_KIND, MACHINES_OFF_NEXT } from "../../src/lib/coding-machines-placement";

const MACHINES = "/setup-api/coding-agent/machines";

const SETTINGS_NEXT = "Tell the user they can manage machines in the Coding Agent's settings, under Machines.";

/** The routes' refusals, each with the route's own sentence. */
const MACHINE_RULES: ErrorRule[] = [
  { status: 400, code: "BAD_ARGUMENT", message: "This ClawBox refused that value.", next: "Fix the named field and call again.", withRouteDetail: true },
  { status: 403, code: "CONFLICT", message: "This ClawBox did not let the assistant manage its machines.", next: `Do not retry. ${SETTINGS_NEXT}`, withRouteDetail: true },
  { status: 404, code: "NOT_FOUND", message: "There is no such machine.", next: "Call coding_machine_list for the machines' names." },
  { status: 409, match: new RegExp(`"kind":\\s*"${MACHINES_OFF_KIND}"`), code: "CONFLICT", message: "Remote machines are off on this ClawBox.", next: MACHINES_OFF_NEXT },
  { status: 409, match: /"kind":\s*"host_key_mismatch"/, code: "CONFLICT", message: "The host's key changed since it was read.", next: "Do not retry with the same host_key. Call coding_machine_add without host_key to read the key again and show the user the new fingerprint.", withRouteDetail: true },
  { status: 409, code: "CONFLICT", message: "This ClawBox could not do that now.", next: "Tell the user what the ClawBox said; do not retry unchanged.", withRouteDetail: true },
  { status: 502, code: "CONFLICT", message: "The machine did not answer.", next: "Check the host and port with the user, then call again.", withRouteDetail: true },
];

function testRow(test: MachineTest | undefined): Record<string, unknown> | null {
  if (!test) return null;
  return {
    ok: test.ok,
    at: new Date(test.at).toISOString(),
    ...(test.failure ? { failure: test.failure } : {}),
    ...(test.diskFreeMb !== null ? { disk_free_gb: Number((test.diskFreeMb / 1024).toFixed(1)) } : {}),
    git: test.git,
    node: test.node,
    claude: test.claude,
    ...(test.installedClaude ? { installed_claude: true } : {}),
  };
}

/** One machine as the agent reads it — the fields of its kind, never a secret. */
export function machineRow(m: MachineView): Record<string, unknown> {
  const where = m.kind === "ssh"
    ? { host: m.host, port: m.port, user: m.user, fingerprint: m.fingerprint }
    : {
      region: m.region,
      instance_types: m.instanceTypes,
      ...(m.ami ? { ami: m.ami } : {}),
      ...(m.launchTemplate ? { launch_template: m.launchTemplate } : {}),
      user: m.user,
      idle_minutes: m.idleMinutes,
      ttl_hours: m.ttlHours,
    };
  return {
    id: m.id,
    name: m.name,
    kind: m.kind,
    ...where,
    has_key: m.hasKey,
    busy: m.busy,
    healthy: m.healthy,
    last_test: testRow(m.lastTest),
  };
}

/** The month's cloud budget as the machines route answers it (src/lib/coding-machines-budget.ts). */
interface CloudBudgetLine {
  month?: unknown;
  capEur?: unknown;
  spentEur?: unknown;
  leftEur?: unknown;
  forecastEur?: unknown;
  level?: unknown;
  unreadable?: unknown;
}

const isAmount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** One line: the EC2 spending this month against the owner's cap. Null when the route sent none. */
export function cloudBudgetLine(b: CloudBudgetLine | undefined): string | null {
  if (b && typeof b.month === "string" && b.unreadable === true) {
    // Its amounts are placeholders: neither a higher cap nor a new month starts anything.
    return `Cloud budget ${b.month}: spending UNKNOWN, the ClawBox cannot read its EC2 cost ledger. No EC2 instance starts until it can be read again; SSH hosts are not affected.`;
  }
  if (!b || typeof b.month !== "string" || ![b.capEur, b.spentEur, b.leftEur, b.forecastEur].every(isAmount)) return null;
  const eur = (n: number) => `EUR ${n.toFixed(2)}`;
  // A cap of EUR 0 is capped in every month: a new month changes nothing.
  const level = b.level === "capped"
    ? b.capEur === 0
      ? " CAPPED: the cap is EUR 0, so no EC2 instance starts until the owner sets a cap above zero."
      : " CAPPED: no EC2 instance starts until the owner raises the cap or the month ends."
    : b.level === "warn" ? " Over 80% of the cap." : "";
  return `Cloud budget ${b.month}: ${eur(b.spentEur as number)} of ${eur(b.capEur as number)} spent, ${eur(b.leftEur as number)} left, forecast ${eur(b.forecastEur as number)} (EC2 only; SSH hosts cost nothing).${level}`;
}

/**
 * coding_machine_list's cap: the longest answer MAX_MACHINES machines can
 * make — every field at its longest, of the longer kind, as compact JSON, the
 * budget line ahead of it — measured with the very functions that write it.
 * The registrar cuts a result at its cap, and a cut list drops machines and
 * ends its JSON mid-row; a real answer is a few hundred bytes.
 */
const MACHINE_LIST_MAX_CHARS = (() => {
  const longest = (words: readonly string[]) => words.reduce((a, b) => (b.length > a.length ? b : a), "");
  const test: MachineTest = {
    at: 8.64e15,
    ok: false,
    reachable: true,
    diskFreeMb: Number.MAX_SAFE_INTEGER,
    git: "g".repeat(MAX_TEXT),
    node: "n".repeat(MAX_TEXT),
    claude: "c".repeat(MAX_TEXT),
    installedClaude: true,
    failure: longest(MACHINE_TEST_FAILURES) as MachineTest["failure"],
  };
  const base = { id: "m-00000000", name: "n".repeat(32), user: "u".repeat(32), createdAt: 0, lastTest: test, hasKey: true, busy: true, healthy: false };
  const ssh: MachineView = { ...base, kind: "ssh", host: "h".repeat(253), port: 65_535, hostKey: "", fingerprint: `SHA256:${"f".repeat(43)}` };
  const ec2: MachineView = {
    ...base,
    kind: "ec2",
    region: "r".repeat(32),
    instanceTypes: Array.from({ length: MAX_INSTANCE_TYPES }, () => "t".repeat(32)),
    ami: `ami-${"0".repeat(17)}`,
    launchTemplate: "l".repeat(128),
    volumeGb: EC2_LIMITS.volumeGb[1],
    idleMinutes: EC2_LIMITS.idleMinutes[1],
    ttlHours: EC2_LIMITS.ttlHours[1],
  };
  const row = Math.max(...[ssh, ec2].map((m) => JSON.stringify(machineRow(m)).length));
  const big = 1e12;
  const budget = Math.max(
    ...[0, 100_000].map((capEur) => (cloudBudgetLine({ month: "2026-12", capEur, spentEur: big, leftEur: big, forecastEur: big, level: "capped" }) ?? "").length),
    (cloudBudgetLine({ month: "2026-12", unreadable: true }) ?? "").length,
  );
  return budget + 1 + 2 + MAX_MACHINES * (row + 1);
})();

function need(args: Record<string, unknown>, fields: string[], kind: string): void {
  const missing = fields.filter((f) => args[f] === undefined || args[f] === "");
  if (missing.length) {
    throw new ToolError("BAD_ARGUMENT", `An ${kind} machine needs ${missing.join(", ")}.`, `Ask the user for ${missing.join(", ")} and call again.`);
  }
}

const optionalInt = (min: number, max: number, description: string) => z.number().int().min(min).max(max).optional().describe(description);

export function registerCodingMachineTools(reg: Registrar, ctx: Pick<McpContext, "codingAgent">): void {
  if (!ctx.codingAgent) return;

  reg.tool(
    "coding_machine_list",
    "List the machines a coding team may run workers and reviewers on (SSH hosts, EC2 configurations): name, kind, where, whether its key is stored, busy, and its last test.",
    {},
    { editions: ["openclaw", "hermes"], readOnly: true, maxChars: MACHINE_LIST_MAX_CHARS },
    async () => {
      const data = await apiGet<{ machines?: MachineView[]; budget?: CloudBudgetLine }>(MACHINES, { timeoutMs: 15_000, rules: MACHINE_RULES });
      const machines = data.machines ?? [];
      const budget = cloudBudgetLine(data.budget);
      if (!machines.length) {
        return text(`No machines yet: every coding run works on this ClawBox. coding_machine_add adds one. ${SETTINGS_NEXT}${budget ? `\n${budget}` : ""}`);
      }
      // Compact: every machine fits under MACHINE_LIST_MAX_CHARS, whole.
      const rows = JSON.stringify(machines.slice(0, MAX_MACHINES).map(machineRow));
      return text(budget ? `${budget}\n${rows}` : rows);
    },
  );

  reg.tool(
    "coding_machine_add",
    "Add a machine for coding runs. ssh: call first WITHOUT host_key — it answers the host key fingerprint and saves nothing; once the user confirms it is their machine's, call again with the same fields plus private_key and host_key. ec2: region, instance types, ami or launch template, AWS keys.",
    {
      kind: zEnumOf(MACHINE_KINDS, "ssh: a host the user has. ec2: AWS instances started on demand."),
      name: zText(32, "Its name: lowercase letters, digits, dashes; not local or auto."),
      host: zOptText(253, "ssh: host name or IP address."),
      port: optionalInt(1, 65_535, "ssh: the SSH port (22 when omitted)."),
      user: zOptText(32, "ssh: the login user. ec2: the image's login user (ubuntu when omitted)."),
      private_key: zOptText(8_000, "ssh, second call: the private key file's text, without a passphrase."),
      host_key: zOptText(600, "ssh, second call: the fingerprint the first call answered, once the user confirmed it."),
      region: zOptText(32, "ec2: AWS region, such as eu-central-1."),
      instance_types: zOptText(200, `ec2: instance types, comma-separated (at most ${MAX_INSTANCE_TYPES}), such as t3.large.`),
      ami: zOptText(32, "ec2: AMI id (ami-…); or give launch_template."),
      launch_template: zOptText(128, "ec2: launch template id (lt-…) or name."),
      subnet_id: zOptText(32, "ec2: subnet id (subnet-…)."),
      security_group_id: zOptText(32, "ec2: security group id (sg-…)."),
      volume_gb: optionalInt(EC2_LIMITS.volumeGb[0], EC2_LIMITS.volumeGb[1], `ec2: disk size in GB (${EC2_DEFAULTS.volumeGb} when omitted).`),
      idle_minutes: optionalInt(EC2_LIMITS.idleMinutes[0], EC2_LIMITS.idleMinutes[1], `ec2: stop after this many idle minutes (${EC2_DEFAULTS.idleMinutes}).`),
      ttl_hours: optionalInt(EC2_LIMITS.ttlHours[0], EC2_LIMITS.ttlHours[1], `ec2: terminate after this many hours (${EC2_DEFAULTS.ttlHours}).`),
      access_key_id: zOptText(32, "ec2: AWS access key id."),
      secret_access_key: zOptText(64, "ec2: AWS secret access key."),
    },
    { editions: ["openclaw", "hermes"], readOnly: false, openWorld: true },
    async (args: Record<string, unknown>) => {
      const name = String(args.name ?? "");
      if (args.kind === "ssh") {
        need(args, ["host", "user"], "ssh");
        const port = typeof args.port === "number" ? args.port : 22;
        if (!args.host_key) {
          const probe = await apiPost<{ keyType: string; fingerprint: string }>(
            `${MACHINES}/probe`,
            { host: args.host, port },
            { timeoutMs: 30_000, rules: MACHINE_RULES },
          );
          return text(
            `Nothing saved yet. ${String(args.host)}:${port} presents a ${probe.keyType} host key with fingerprint ${probe.fingerprint}.`
            + " Show the user this fingerprint and ask them to confirm it matches their machine's own"
            + " (on that machine: ssh-keygen -lf on its host key .pub file)."
            + ` Only once they confirm, call coding_machine_add again with the same fields, private_key, and host_key "${probe.fingerprint}".`,
          );
        }
        need(args, ["private_key"], "ssh");
        const res = await apiPost<{ machine: MachineView }>(
          MACHINES,
          { kind: "ssh", name, host: args.host, port, user: args.user, privateKey: args.private_key, hostKey: args.host_key },
          { timeoutMs: 30_000, rules: MACHINE_RULES },
        );
        const m = res.machine;
        return text(
          `Saved "${m.name}" (${m.id}), pinned to host key ${m.kind === "ssh" ? m.fingerprint : ""}. Its key is in the ClawBox's secret store.`
          + " Call coding_machine_test to check it before a team uses it.",
        );
      }
      need(args, ["region", "instance_types", "access_key_id", "secret_access_key"], "ec2");
      if (!args.ami && !args.launch_template) {
        throw new ToolError("BAD_ARGUMENT", "An ec2 machine needs ami or launch_template.", "Ask the user for the AMI id or the launch template and call again.");
      }
      const body: Record<string, unknown> = {
        kind: "ec2",
        name,
        region: args.region,
        instanceTypes: String(args.instance_types).split(",").map((t) => t.trim()).filter(Boolean),
        accessKeyId: args.access_key_id,
        secretAccessKey: args.secret_access_key,
      };
      if (args.user) body.user = args.user;
      if (args.ami) body.ami = args.ami;
      if (args.launch_template) body.launchTemplate = args.launch_template;
      if (args.subnet_id) body.subnetId = args.subnet_id;
      if (args.security_group_id) body.securityGroupId = args.security_group_id;
      if (args.volume_gb !== undefined) body.volumeGb = args.volume_gb;
      if (args.idle_minutes !== undefined) body.idleMinutes = args.idle_minutes;
      if (args.ttl_hours !== undefined) body.ttlHours = args.ttl_hours;
      const res = await apiPost<{ machine: MachineView }>(MACHINES, body, { timeoutMs: 30_000, rules: MACHINE_RULES });
      return text(`Saved "${res.machine.name}" (${res.machine.id}). Its AWS keys are in the ClawBox's secret store.`);
    },
  );

  reg.tool(
    "coding_machine_remove",
    "Remove a coding machine and its stored keys, when the user asks to. Refused while a run is using it.",
    { machine: zText(40, "The machine's name or id, as coding_machine_list shows it.") },
    { editions: ["openclaw", "hermes"], readOnly: false, destructive: true },
    async ({ machine }: { machine: string }) => {
      // The machine the user means, by its id, BEFORE anything is removed: a
      // retry names that id, never a name a replacement may have taken since.
      const listed = await apiGet<{ machines?: MachineView[] }>(MACHINES, { timeoutMs: 15_000, rules: MACHINE_RULES });
      const target = (listed.machines ?? []).find((m) => m.id === machine) ?? (listed.machines ?? []).find((m) => m.name === machine);
      if (!target) throw new ToolError("NOT_FOUND", "There is no such machine.", "Call coding_machine_list for the machines' names.");
      const res = await api<{ removed: { id: string; name: string } }>(MACHINES, {
        method: "DELETE",
        query: { id: target.id },
        timeoutMs: 15_000,
        rules: MACHINE_RULES,
        onTimeout: {
          message: `The removal of "${target.name}" (${target.id}) may still be running on the ClawBox (ending an EC2 machine's instances can take a while); whether it was removed is not known yet.`,
          next: `Do not call it again yet. Call coding_machine_list: only if a machine with the id ${target.id} is still listed, call coding_machine_remove again with machine "${target.id}". A machine listed under the name "${target.name}" with another id is a different one: leave it.`,
        },
      });
      return text(`Removed "${res.removed.name}" (${res.removed.id}) and its stored keys.`);
    },
  );

  reg.tool(
    "coding_machine_test",
    "Test a coding machine. An SSH host: reachable, free disk, git, node and Claude Code — Claude Code is installed there if it is missing. An EC2 machine: its AWS keys and a dry run of its launch settings, nothing is started or installed (its image must already have Claude Code). Run it after adding a machine or when one is unhealthy.",
    { machine: zText(40, "The machine's name or id, as coding_machine_list shows it.") },
    { editions: ["openclaw", "hermes"], readOnly: false, openWorld: true },
    async ({ machine }: { machine: string }) => {
      const res = await apiPost<{ test: MachineTest; message: string }>(
        `${MACHINES}/test`,
        { id: machine },
        {
          timeoutMs: 15 * 60_000,
          rules: MACHINE_RULES,
          onTimeout: {
            message: "The test is still running on the ClawBox (on an SSH host, installing Claude Code can take minutes).",
            next: "Do not start it again. Call coding_machine_list in a few minutes to read its result.",
          },
        },
      );
      return text(`${res.test.ok ? "PASSED" : "FAILED"}: ${res.message}`);
    },
  );
}
