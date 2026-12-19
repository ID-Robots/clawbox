/**
 * The diagnostics bundle (TASK-3508): one zip for a support ticket, every text
 * scrubbed before it goes in.
 *
 * The property under test: a credential placed in the system info, in an
 * update log and in a service journal leaves the zip in none of its entries —
 * not whole, and not as any eight-character piece of it — while the zip stays
 * a valid archive a support person can read.
 *
 * Every fake secret is built at run time from pieces, so no scanner reads one
 * in this file. Placeholders only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  DIAGNOSTICS_UPDATE_LOG_TAIL_BYTES,
  diagnosticsFileName,
  diagnosticsSources,
  diagnosticsUnits,
  scrubDiagnosticsText,
  type DiagnosticsDeps,
} from "@/lib/diagnostics-bundle";
import { zipStream } from "@/lib/zip-writer";
import { saveEnv } from "@/tests/helpers/env";
import { journalctlModel, type ModelJournal } from "@/tests/helpers/journalctl-model";
import { unzip } from "@/tests/helpers/unzip";

/** A distinct credential-looking value per shape: no two share a long piece, none reads as a word. */
const val = (n: number) => ["Q", String(n), "x7Lm", "R2vP9k", String(n * 7), "Tz4Wq"].join("");
const join = (...parts: string[]) => parts.join("");

const LAN_IP = ["192", "168", "1", "50"].join(".");
const EMAIL = join("support.lead", "@", "acme-corp", ".com");
const JWT = join("ey", "JhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiJhY21lIn0", ".", "c2lnbmF0dXJlLWFjbWU");

/** Each line carries one secret; `secret` is what must not survive. */
const SHAPES: { label: string; line: string; secret: string }[] = [
  { label: "sk- key", line: `provider refused key ${join("sk", "-", val(1))}`, secret: join("sk", "-", val(1)) },
  { label: "claw_ key", line: `ClawBox AI said 401 for ${join("claw", "_", val(2))}`, secret: join("claw", "_", val(2)) },
  { label: "ghp_ token", line: `git auth with ${join("gh", "p_", val(3))}`, secret: join("gh", "p_", val(3)) },
  { label: "github_pat_", line: `push with ${join("github", "_pat_", val(4), "_", val(40))}`, secret: join("github", "_pat_", val(4), "_", val(40)) },
  { label: "xoxb-", line: `slack ${join("xo", "xb-", val(5))}`, secret: join("xo", "xb-", val(5)) },
  { label: "AKIA", line: `aws id ${join("AK", "IA", "ACMEGLOBEX234567")}`, secret: join("AK", "IA", "ACMEGLOBEX234567") },
  { label: "JWT", line: `session jwt ${JWT} expired`, secret: JWT },
  { label: "Authorization: Bearer", line: `Authorization: Bearer ${val(8)}`, secret: val(8) },
  { label: "password=", line: `smtp login password=${val(9)} failed`, secret: val(9) },
  { label: "token=", line: `retry token=${val(10)} later`, secret: val(10) },
  { label: "CLAWAI_TOKEN=", line: `env CLAWAI_TOKEN=${val(11)}`, secret: val(11) },
  { label: '"api_key": "…"', line: `{"api_key": "${val(12)}", "model": "acme-large"}`, secret: val(12) },
  // The value's first word is not all of it.
  { label: 'DB_PASSWORD="… …"', line: `DB_PASSWORD="${val(18)} ${val(19)}" set`, secret: val(19) },
  // Nor is the part before a comma: no text may follow the placeholder.
  { label: 'DB_PASSWORD="…,…"', line: `DB_PASSWORD="${val(20)},${val(21)}" set`, secret: val(21) },
  // A template is a reference only without a space: this one carries the secret.
  { label: "quoted template with a default", line: `DB_PASSWORD='{{ .Values.pw | default "${val(22)}" }}'`, secret: val(22) },
  { label: "Cookie:", line: `Cookie: session=${val(13)}; theme=dark`, secret: val(13) },
  { label: "Set-Cookie:", line: `Set-Cookie: clawbox_session=${val(14)}; Path=/; HttpOnly`, secret: val(14) },
  // On an address, not a name: `user:password@name.com` is already an email to the shared rule.
  { label: "URL userinfo", line: `clone https://acme:${val(15)}@${LAN_IP}/repo.git`, secret: val(15) },
  { label: "Authorization: Basic", line: `Authorization: Basic ${val(17)}`, secret: val(17) },
  { label: "URL ?token=", line: `GET https://api.globex.com/v1/items?token=${val(16)}&page=2`, secret: val(16) },
  { label: "email", line: `mail from ${EMAIL} bounced`, secret: EMAIL },
  { label: "LAN IP", line: `peer ${LAN_IP} connected`, secret: LAN_IP },
];

/** A credential no pattern knows, held by the box itself: only the literal pass can take it. */
const BOX_SECRET = join("Zx9", "~weird~", "shape~", "Q1w2e3");
const HOST = "acme-lab-box";
const UPDATE_ID = "20261214T093000Z-acde";

/** Every eight-character piece of a secret: a value cut in half by a rule still leaks. */
function pieces(secret: string): string[] {
  if (secret.length <= 8) return [secret];
  return Array.from({ length: secret.length - 7 }, (_, i) => secret.slice(i, i + 8));
}

async function collectZip(deps: Partial<DiagnosticsDeps>): Promise<Map<string, string>> {
  const chunks: Buffer[] = [];
  for await (const chunk of zipStream(diagnosticsSources(deps))) chunks.push(chunk);
  // unzip() checks the archive as an unzipper would: directory, headers, CRCs.
  return new Map(unzip(Buffer.concat(chunks)).map((e) => [e.name, e.data.toString("utf8")]));
}

function modelExec(units: Record<string, ModelJournal>): { exec: DiagnosticsDeps["exec"]; calls: { cmd: string; args: readonly string[] }[] } {
  const model = journalctlModel(units);
  const calls: { cmd: string; args: readonly string[] }[] = [];
  return {
    calls,
    exec: async (cmd, args) => {
      calls.push({ cmd, args });
      const answer = model(cmd, args);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

let root: string;
let restoreEnv: () => void;

beforeEach(() => {
  restoreEnv = saveEnv("CLAWBOX_ROOT");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "diagnostics-bundle-"));
  process.env.CLAWBOX_ROOT = root;
});

afterEach(() => {
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
});

/** An update log on disk, read by the bundle's own reader: ANSI colour, the secrets, and the loopback gateway. */
function writeUpdateLog(id: string, body: string): void {
  const dir = path.join(root, "data", "update-logs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.log`), body);
}

function baseDeps(exec: DiagnosticsDeps["exec"]): Partial<DiagnosticsDeps> {
  return {
    system: async () => ({ hostname: HOST, networkIp: LAN_IP, cpus: 4, notes: SHAPES.map((s) => s.line) }),
    edition: () => "openclaw",
    harness: async () => "openclaw",
    versions: async () => ({ clawbox: { current: "4.5.0" }, openclaw: { current: "2026.12.1" } }),
    build: async () => ({ build: { shortCommit: "abc1234", branch: "beta" } }),
    exec,
    secrets: async () => [BOX_SECRET],
    hostNames: () => [HOST],
    now: () => Date.UTC(2026, 11, 15, 10, 15, 0),
  };
}

describe("diagnostics bundle", () => {
  it("leaves no secret shape in any entry, from system info, an update log or a service log", async () => {
    const colour = (s: string) => `\u001b[1;32m${s}\u001b[0m`;
    writeUpdateLog(UPDATE_ID, [
      colour("▶ step 1/3 openclaw_install"),
      ...SHAPES.map((s) => s.line),
      `box credential ${BOX_SECRET} in the installer output`,
      "gateway answered on 127.0.0.1:18789",
      "",
    ].join("\n"));
    const { exec, calls } = modelExec({
      "clawbox-setup": [...SHAPES.map((s) => `${HOST} node[812]: ${s.line}`), `${HOST} node[812]: saw ${BOX_SECRET}`],
      "clawbox-gateway": ["gateway ready on 127.0.0.1:18789", ...SHAPES.map((s) => s.line)],
      "clawbox-embed": ["embedding service started"],
    });

    const entries = await collectZip(baseDeps(exec));

    expect([...entries.keys()].sort()).toEqual([
      "README.txt",
      "services/clawbox-embed.log",
      "services/clawbox-gateway.log",
      "services/clawbox-setup.log",
      "system.json",
      `update-logs/${UPDATE_ID}.log`,
    ]);
    // Each placement really carried the shapes in: the redaction is what took them out.
    expect(entries.get("system.json")).toContain("[redacted]");
    expect(entries.get(`update-logs/${UPDATE_ID}.log`)).toContain("[redacted]");
    expect(entries.get("services/clawbox-setup.log")).toContain("[redacted]");

    const secrets = [...SHAPES.map((s) => s.secret), BOX_SECRET, HOST];
    for (const [name, text] of entries) {
      for (const secret of secrets) {
        for (const piece of pieces(secret)) {
          expect(text.includes(piece), `${name} keeps "${piece}"`).toBe(false);
        }
      }
      expect(text, `${name} keeps an ANSI code`).not.toContain("\u001b");
    }

    // The diagnosis itself survives: the loopback gateway, the step, the unit's own words.
    expect(entries.get(`update-logs/${UPDATE_ID}.log`)).toContain("▶ step 1/3 openclaw_install");
    expect(entries.get(`update-logs/${UPDATE_ID}.log`)).toContain("127.0.0.1:18789");
    expect(entries.get("services/clawbox-embed.log")).toContain("embedding service started");
    expect(JSON.parse(entries.get("system.json")!)).toMatchObject({ edition: "openclaw", activeHarness: "openclaw", system: { cpus: 4 } });
    expect(entries.get("README.txt")).toContain("nothing was sent anywhere");

    // journalctl straight, no shell: the recent lines of each unit.
    expect(calls.map((c) => c.cmd)).toEqual(["/usr/bin/journalctl", "/usr/bin/journalctl", "/usr/bin/journalctl"]);
    expect(calls[0].args).toEqual(["-u", "clawbox-setup", "-n", "400", "--no-pager", "-o", "short-iso"]);
  });

  it("scrubs each shape on its own line", () => {
    for (const shape of SHAPES) {
      const out = scrubDiagnosticsText(shape.line);
      expect(out.includes(shape.secret), `${shape.label}: ${out}`).toBe(false);
      expect(out, shape.label).toContain("[redacted]");
    }
  });

  it("keeps a whole placeholder as it is, and nothing that follows one", () => {
    for (const kept of ['DB_PASSWORD="[redacted]"', "DB_PASSWORD='<redacted>'", "token=[redacted] next", "Authorization: Bearer [redacted]  ", "--token [redacted]"]) {
      expect(scrubDiagnosticsText(kept)).toBe(kept);
    }
    expect(scrubDiagnosticsText("--token=[REDACTED] failed")).toBe("--token=[redacted] failed");
    expect(scrubDiagnosticsText(`Cookie: [redacted]; sid=${val(23)}`)).toBe("Cookie: [redacted]");
    expect(scrubDiagnosticsText(`--token [redacted],${val(24)}`)).toBe("--token [redacted]");
  });

  it("keeps a plain reference, and redacts one that carries a default", () => {
    const canary = val(25);
    for (const op of [":-", "-", ":=", ":?", ":+"]) {
      for (const line of [`DB_PASSWORD="\${P${op}${canary}}"`, `DB_PASSWORD='\${P${op}${canary}}'`, `--password \${P${op}${canary}}`, `password: "\${P${op}${canary}}"`]) {
        const out = scrubDiagnosticsText(line);
        expect(out.includes(canary), `${line} => ${out}`).toBe(false);
        expect(out, line).toContain("[redacted]");
      }
    }
    for (const kept of ['DB_PASSWORD="${P}"', "DB_PASSWORD=${P}", "--password ${P}", 'DB_PASSWORD="$P"', "--password $P", "DB_PASSWORD=%P%", 'DB_PASSWORD="%P%"', 'DB_PASSWORD="{{ .Name }}"', "DB_PASSWORD='{{ .Name }}'"]) {
      expect(scrubDiagnosticsText(kept)).toBe(kept);
    }
  });

  it("leaves no reference default in the zip", async () => {
    const canary = val(26);
    const entries = await collectZip({
      ...baseDeps(modelExec({ "clawbox-setup": [`${HOST} node[812]: DB_PASSWORD="\${P:-${canary}}"`, `${HOST} node[812]: --password \${P:-${canary}}`, `${HOST} node[812]: DB_PASSWORD="\${P}"`] }).exec),
    });
    const all = [...entries.values()].join("\n");
    expect(all).not.toContain(canary);
    expect(all).toContain('DB_PASSWORD="${P}"');
  });

  it("puts only the end of a long update log in, and says so", async () => {
    const filler = "x".repeat(99);
    const lines = Array.from({ length: Math.ceil((DIAGNOSTICS_UPDATE_LOG_TAIL_BYTES * 1.5) / 100) }, () => filler);
    writeUpdateLog(UPDATE_ID, ["FIRST-LINE-MARKER", ...lines, "LAST-LINE-MARKER", ""].join("\n"));
    const entries = await collectZip(baseDeps(modelExec({}).exec));
    const log = entries.get(`update-logs/${UPDATE_ID}.log`)!;
    expect(log).toContain("LAST-LINE-MARKER");
    expect(log).not.toContain("FIRST-LINE-MARKER");
    expect(log).toContain("earlier lines were left out");
    expect(log.length).toBeLessThan(DIAGNOSTICS_UPDATE_LOG_TAIL_BYTES + 1024);
  });

  it("turns a source that cannot be read into a note, and still writes a valid zip", async () => {
    const { exec } = modelExec({ "clawbox-setup": ["setup ok"] });
    const failing: DiagnosticsDeps["exec"] = async (cmd, args) => {
      if (args.includes("clawbox-embed")) throw new Error("Command failed: journalctl\nNo journal files were opened due to insufficient permissions.");
      return exec(cmd, args, { timeout: 1, maxBuffer: 1 });
    };
    const entries = await collectZip({
      ...baseDeps(failing),
      harness: async () => "hermes",
      versions: async () => { throw new Error(`fetch failed for https://acme:${val(31)}@${LAN_IP}/tags`); },
    });

    expect(entries.has("services/clawbox-hermes-dashboard.log")).toBe(true);
    expect(entries.has("services/clawbox-gateway.log")).toBe(false);
    expect(entries.get("services/clawbox-embed.log")).toContain("The journal of clawbox-embed could not be read");
    expect(JSON.parse(entries.get("system.json")!).versions.unavailable).toContain("Versions could not be read");
    const readme = entries.get("README.txt")!;
    expect(readme).toContain("The journal of clawbox-embed could not be read");
    expect(readme).toContain("This box has no update logs yet.");
    for (const text of entries.values()) {
      expect(text).not.toContain(val(31));
      expect(text).not.toContain(LAN_IP);
    }
  });

  it("keeps system.json valid JSON with a string longer than a line's cap", async () => {
    const long = "acme ".repeat(1000);
    const entries = await collectZip({ ...baseDeps(modelExec({}).exec), system: async () => ({ cpus: 4, kernel: long, proxy: { authorization: `Basic ${val(42)}` } }) });
    expect(entries.get("system.json")).not.toContain(val(42));
    const system = JSON.parse(entries.get("system.json")!);
    expect(system.system.cpus).toBe(4);
    expect(system.system.kernel.startsWith("acme acme")).toBe(true);
  });

  it("takes out the rest of a private key whose BEGIN line fell before an update log's tail", async () => {
    const armour = (edge: string) => join("-----", edge, " PRIVATE", " KEY-----");
    const payload = Array.from({ length: 24 }, (_, i) => `${val(50 + i)}${val(80 + i)}${val(110 + i)}`.slice(0, 64));
    const key = [armour("BEGIN"), ...payload, armour("END")].join("\n");
    const filler = "x".repeat(99);
    // The tail starts about halfway through the key.
    const after = Array.from({ length: Math.ceil((DIAGNOSTICS_UPDATE_LOG_TAIL_BYTES - key.length / 2) / 100) }, () => filler);
    writeUpdateLog(UPDATE_ID, [filler, filler, key, ...after, "LAST-LINE-MARKER", ""].join("\n"));
    const log = (await collectZip(baseDeps(modelExec({}).exec))).get(`update-logs/${UPDATE_ID}.log`)!;
    expect(log).toContain("earlier lines were left out");
    expect(log).toContain("LAST-LINE-MARKER");
    expect(log).not.toContain(armour("END"));
    for (const line of payload) {
      for (const piece of pieces(line)) expect(log.includes(piece), `keeps "${piece}"`).toBe(false);
    }
    // Lines after the key are the log's, and stay.
    expect(log).toContain(`[redacted]\n${filler}`);
  });

  it("matches a saved email app password with spaces and no digit, spaced or not", async () => {
    const restore = saveEnv("ACME_MAIL_PASSWORD");
    try {
      const app = ["qwer", "tyui", "opas", "dfgh"];
      process.env.ACME_MAIL_PASSWORD = app.join(" ");
      const deps = baseDeps(modelExec({
        "clawbox-setup": [`${HOST} node[812]: smtp login with ${app.join(" ")} refused`, `${HOST} node[812]: retry ${app.join("")} refused`],
      }).exec);
      // The box's own reader, which reads the environment.
      delete deps.secrets;
      const log = (await collectZip(deps)).get("services/clawbox-setup.log")!;
      expect(log).toContain("smtp login with [redacted] refused");
      expect(log).toContain("retry [redacted] refused");
    } finally {
      restore();
    }
  });

  it("names the units by harness and the file by a UTC stamp", () => {
    expect(diagnosticsUnits("openclaw")).toEqual(["clawbox-setup", "clawbox-gateway", "clawbox-embed"]);
    expect(diagnosticsUnits("hermes")).toEqual(["clawbox-setup", "clawbox-hermes-dashboard", "clawbox-embed"]);
    expect(diagnosticsUnits(null)).toEqual(["clawbox-setup", "clawbox-gateway", "clawbox-hermes-dashboard", "clawbox-embed"]);
    expect(diagnosticsFileName(Date.UTC(2026, 11, 15, 10, 15, 0))).toBe("clawbox-diagnostics-20261215T101500Z.zip");
  });
});
