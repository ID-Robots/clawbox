/**
 * The coding Machines tools (mcp/tools/coding-machines.ts, TASK-3655):
 * coding_machine_list / _add / _remove / _test over
 * /setup-api/coding-agent/machines.
 *
 * What the agent sees: the family exists only where the coding agent does; an
 * SSH host is added in two calls — the first reads the host key and answers
 * its fingerprint with NOTHING saved, the second repeats it as `host_key` and
 * saves; no result carries a private key or an AWS secret; a changed host key
 * is a refusal it must not retry unchanged.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { apiGet, apiPost, api } = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn(), api: vi.fn() }));

vi.mock("../../../mcp/lib/api", async () => {
  const { ApiError, matchRule } = await import("../../../mcp/lib/errors");
  const withRules =
    (fn: (...a: unknown[]) => unknown) =>
    async (path: string, ...rest: unknown[]) => {
      try {
        return await fn(path, ...rest);
      } catch (err) {
        const opts = (rest[rest.length - 1] ?? {}) as { rules?: Parameters<typeof matchRule>[1] };
        if (err instanceof ApiError) throw matchRule(err, opts?.rules) ?? err;
        throw err;
      }
    };
  return {
    api: withRules(api),
    apiGet: withRules(apiGet),
    apiPost: withRules(apiPost),
    apiTry: async () => null,
    API_BASE: "http://127.0.0.1:80",
    CLAWBOX_ROOT: "/home/clawbox/clawbox",
  };
});

import { captureRegistrar } from "../helpers/mcp-registrar";
import { registerCodingMachineTools } from "../../../mcp/tools/coding-machines";
import { ApiError } from "../../../mcp/lib/errors";
import { BANNED_DESCRIPTION_RE, MAX_DESCRIPTION_CHARS, paramDescriptionViolations } from "../../../mcp/lib/register";
import { PARAM_NAME_RE } from "../../../mcp/lib/schema";

const TOOLS = ["coding_machine_add", "coding_machine_list", "coding_machine_remove", "coding_machine_test"];

function harness(edition: "openclaw" | "hermes" = "openclaw", codingAgent = true) {
  const h = captureRegistrar(edition);
  registerCodingMachineTools(h.reg, { codingAgent });
  return h;
}

const FINGERPRINT = `SHA256:${"Q".repeat(43)}`;
/** Made-up key material: what must never come back out of a tool. */
const KEY_BODY = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQ";
const PRIVATE_KEY = `-----BEGIN ${"OPENSSH"} PRIVATE KEY-----\n${KEY_BODY}\n-----END ${"OPENSSH"} PRIVATE KEY-----`;
const AWS_SECRET = `EXAMPLE${"0".repeat(31)}+/`;

const SSH_VIEW = {
  id: "m-abcd1234",
  name: "build-pc",
  kind: "ssh",
  user: "dev",
  host: "203.0.113.10",
  port: 22,
  hostKey: "203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExample",
  fingerprint: FINGERPRINT,
  createdAt: 1_700_000_000_000,
  hasKey: true,
  busy: false,
  healthy: true,
  lastTest: { at: 1_700_000_100_000, ok: true, reachable: true, diskFreeMb: 51_200, git: "git version 2.43.0", node: "v22.11.0", claude: "2.1.0 (Claude Code)", installedClaude: false, failure: null },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("registration", () => {
  it("is the coding agent's family, on both editions, and nowhere without it", () => {
    for (const edition of ["openclaw", "hermes"] as const) {
      expect(harness(edition).names().sort()).toEqual(TOOLS);
      expect(harness(edition, false).names()).toEqual([]);
    }
    const h = harness();
    expect(h.get("coding_machine_list").opts.readOnly).toBe(true);
    expect(h.get("coding_machine_remove").opts.destructive).toBe(true);
    expect(h.get("coding_machine_add").opts.readOnly).toBe(false);
  });

  it("keeps its descriptions and parameters within the server's rules", () => {
    for (const tool of harness().tools.values()) {
      expect(tool.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
      expect(tool.description).not.toMatch(BANNED_DESCRIPTION_RE);
      for (const param of Object.keys(tool.shape)) expect(param).toMatch(PARAM_NAME_RE);
      expect(paramDescriptionViolations({ name: tool.name, description: tool.description, params: Object.keys(tool.shape), shape: tool.shape, opts: tool.opts })).toEqual([]);
    }
  });
});

describe("coding_machine_add, ssh", () => {
  it("first answers the fingerprint and saves nothing", async () => {
    apiPost.mockResolvedValueOnce({ host: "203.0.113.10", port: 22, keyType: "ssh-ed25519", hostKey: SSH_VIEW.hostKey, fingerprint: FINGERPRINT });
    const out = await harness().call("coding_machine_add", { kind: "ssh", name: "build-pc", host: "203.0.113.10", user: "dev", private_key: PRIVATE_KEY });
    expect(out.isError).toBe(false);
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost.mock.calls[0][0]).toBe("/setup-api/coding-agent/machines/probe");
    // The probe gets the host and nothing else — never the key.
    expect(apiPost.mock.calls[0][1]).toEqual({ host: "203.0.113.10", port: 22 });
    const text = (out as { text: string }).text;
    expect(text).toMatch(/^Nothing saved yet\./);
    expect(text).toContain(FINGERPRINT);
    expect(text).toContain(`host_key "${FINGERPRINT}"`);
    expect(text).not.toContain(KEY_BODY);
  });

  it("saves on the second call, with the fingerprint as host_key, and answers no key", async () => {
    apiPost.mockResolvedValueOnce({ machine: SSH_VIEW });
    const out = await harness().call("coding_machine_add", {
      kind: "ssh", name: "build-pc", host: "203.0.113.10", port: 22, user: "dev", private_key: PRIVATE_KEY, host_key: FINGERPRINT,
    });
    expect(out.isError).toBe(false);
    expect(apiPost).toHaveBeenCalledWith(
      "/setup-api/coding-agent/machines",
      { kind: "ssh", name: "build-pc", host: "203.0.113.10", port: 22, user: "dev", privateKey: PRIVATE_KEY, hostKey: FINGERPRINT },
      expect.anything(),
    );
    const text = (out as { text: string }).text;
    expect(text).toContain("m-abcd1234");
    expect(text).toContain(FINGERPRINT);
    expect(text).not.toContain(KEY_BODY);
  });

  it("asks for the key before the second call goes anywhere", async () => {
    const out = await harness().call("coding_machine_add", { kind: "ssh", name: "build-pc", host: "203.0.113.10", user: "dev", host_key: FINGERPRINT });
    expect(out).toMatchObject({ isError: true, error: { code: "BAD_ARGUMENT" } });
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("says a changed host key is not to be retried unchanged", async () => {
    apiPost.mockRejectedValueOnce(new ApiError(409, JSON.stringify({ error: "203.0.113.10:22 no longer presents the key that was shown. Nothing was saved.", kind: "host_key_mismatch" })));
    const out = await harness().call("coding_machine_add", {
      kind: "ssh", name: "build-pc", host: "203.0.113.10", user: "dev", private_key: PRIVATE_KEY, host_key: FINGERPRINT,
    });
    expect(out).toMatchObject({ isError: true, error: { code: "CONFLICT" } });
    const envelope = JSON.stringify((out as { error: unknown }).error);
    expect(envelope).toMatch(/without host_key/);
    expect(envelope).not.toContain(KEY_BODY);
  });
});

describe("coding_machine_add, ec2", () => {
  it("maps the flat fields and answers no secret", async () => {
    apiPost.mockResolvedValueOnce({ machine: { id: "m-ec2ec2ec", name: "cloud", kind: "ec2" } });
    const out = await harness().call("coding_machine_add", {
      kind: "ec2", name: "cloud", region: "eu-central-1", instance_types: "t3.large, m7i.xlarge", ami: "ami-0123456789abcdef0",
      access_key_id: "EXAMPLEKEYID", secret_access_key: AWS_SECRET, idle_minutes: 30,
    });
    expect(out.isError).toBe(false);
    expect(apiPost.mock.calls[0][1]).toEqual({
      kind: "ec2", name: "cloud", region: "eu-central-1", instanceTypes: ["t3.large", "m7i.xlarge"], ami: "ami-0123456789abcdef0",
      accessKeyId: "EXAMPLEKEYID", secretAccessKey: AWS_SECRET, idleMinutes: 30,
    });
    expect((out as { text: string }).text).not.toContain(AWS_SECRET);
  });

  it("needs an image or a launch template", async () => {
    const out = await harness().call("coding_machine_add", {
      kind: "ec2", name: "cloud", region: "eu-central-1", instance_types: "t3.large", access_key_id: "EXAMPLEKEYID", secret_access_key: AWS_SECRET,
    });
    expect(out).toMatchObject({ isError: true, error: { code: "BAD_ARGUMENT" } });
    expect(apiPost).not.toHaveBeenCalled();
  });
});

describe("coding_machine_list, _remove, _test", () => {
  it("lists rows without a key", async () => {
    apiGet.mockResolvedValueOnce({ machines: [SSH_VIEW] });
    const out = await harness().call("coding_machine_list", {});
    const rows = JSON.parse((out as { text: string }).text) as Record<string, unknown>[];
    expect(rows).toEqual([expect.objectContaining({ id: "m-abcd1234", name: "build-pc", kind: "ssh", host: "203.0.113.10", fingerprint: FINGERPRINT, has_key: true, busy: false, healthy: true })]);
    expect(rows[0].last_test).toMatchObject({ ok: true, disk_free_gb: 50, claude: "2.1.0 (Claude Code)" });
    expect(Object.keys(rows[0])).not.toContain("hostKey");
  });

  it("leads with one line of the month's cloud budget when the route sends it", async () => {
    const budget = { month: "2026-12", capEur: 200, spentEur: 171.5, leftEur: 28.5, forecastEur: 240, level: "warn" };
    apiGet.mockResolvedValueOnce({ machines: [SSH_VIEW], budget });
    const out = (await harness().call("coding_machine_list", {})) as { text: string };
    const [line, ...rest] = out.text.split("\n");
    expect(line).toBe("Cloud budget 2026-12: EUR 171.50 of EUR 200.00 spent, EUR 28.50 left, forecast EUR 240.00 (EC2 only; SSH hosts cost nothing). Over 80% of the cap.");
    expect(JSON.parse(rest.join("\n"))).toEqual([expect.objectContaining({ name: "build-pc" })]);
    apiGet.mockResolvedValueOnce({ machines: [], budget: { ...budget, level: "capped" } });
    expect(((await harness().call("coding_machine_list", {})) as { text: string }).text).toMatch(/^No machines yet[^\n]*\nCloud budget 2026-12: .* CAPPED/);
  });

  it("never tells the owner to wait for a new month when the cap is EUR 0", async () => {
    apiGet.mockResolvedValueOnce({ machines: [], budget: { month: "2026-12", capEur: 0, spentEur: 0, leftEur: 0, forecastEur: 0, level: "capped" } });
    const text = ((await harness().call("coding_machine_list", {})) as { text: string }).text;
    expect(text).toMatch(/CAPPED: the cap is EUR 0, so no EC2 instance starts until the owner sets a cap above zero\.$/);
    expect(text).not.toMatch(/month ends/);
  });

  it("says the spending is unknown when the ledger cannot be read, never its placeholder zeroes", async () => {
    apiGet.mockResolvedValueOnce({ machines: [], budget: { month: "2026-12", capEur: 200, spentEur: 0, leftEur: 0, forecastEur: 0, level: "capped", unreadable: true } });
    const text = ((await harness().call("coding_machine_list", {})) as { text: string }).text;
    expect(text).toMatch(/\nCloud budget 2026-12: spending UNKNOWN, .*No EC2 instance starts until it can be read again/);
    expect(text).not.toMatch(/EUR 0\.00|raises the cap/);
  });

  it("says a removal that timed out may still be running: check the list for that machine's id before trying again, with the id", async () => {
    apiGet.mockResolvedValueOnce({ machines: [SSH_VIEW] });
    api.mockResolvedValueOnce({ removed: { id: "m-abcd1234", name: "build-pc" } });
    await harness().call("coding_machine_remove", { machine: "build-pc" });
    const { onTimeout } = api.mock.calls[0][1] as { onTimeout?: { message: string; next: string } };
    expect(onTimeout?.message).toMatch(/not known/);
    expect(onTimeout?.next).toMatch(/^Do not call it again yet\. Call coding_machine_list/);
    // A retry names the id it meant: never a replacement that took the name since.
    expect(onTimeout?.next).toContain('only if a machine with the id m-abcd1234 is still listed, call coding_machine_remove again with machine "m-abcd1234"');
    expect(onTimeout?.next).toMatch(/under the name "build-pc" with another id is a different one: leave it/);
  });

  it("says when there are none", async () => {
    apiGet.mockResolvedValueOnce({ machines: [] });
    expect(((await harness().call("coding_machine_list", {})) as { text: string }).text).toMatch(/^No machines yet/);
  });

  it("removes by name or id through DELETE — always by the id the name stood for when it was asked", async () => {
    for (const machine of ["build-pc", "m-abcd1234"]) {
      apiGet.mockResolvedValueOnce({ machines: [SSH_VIEW] });
      api.mockResolvedValueOnce({ removed: { id: "m-abcd1234", name: "build-pc" } });
      const out = await harness().call("coding_machine_remove", { machine });
      expect(api).toHaveBeenLastCalledWith("/setup-api/coding-agent/machines", expect.objectContaining({ method: "DELETE", query: { id: "m-abcd1234" } }));
      expect((out as { text: string }).text).toContain("Removed \"build-pc\"");
    }
  });

  it("removes nothing for a name that is not on the list", async () => {
    apiGet.mockResolvedValueOnce({ machines: [SSH_VIEW] });
    const out = await harness().call("coding_machine_remove", { machine: "other-pc" });
    expect(out).toMatchObject({ isError: true, error: { code: "NOT_FOUND" } });
    expect(api).not.toHaveBeenCalled();
  });

  it("lists ten machines with every field at its longest whole, through the registrar's cap", async () => {
    const test = { at: 8.64e15, ok: false, reachable: true, diskFreeMb: Number.MAX_SAFE_INTEGER, git: "g".repeat(80), node: "n".repeat(80), claude: "c".repeat(80), installedClaude: true, failure: "host_key_changed" };
    const ec2 = (i: number) => ({
      id: `m-abcd12${String(i).padStart(2, "0")}`, name: `n${"x".repeat(29)}${String(i).padStart(2, "0")}`, kind: "ec2", user: "u".repeat(32), createdAt: 1, hasKey: true, busy: true, healthy: false, lastTest: test,
      region: `ap-${"s".repeat(26)}-1`, instanceTypes: Array.from({ length: 8 }, (_, k) => `${"t".repeat(15)}${k}.${"x".repeat(15)}`), ami: `ami-${"0".repeat(17)}`, launchTemplate: "l".repeat(128),
      volumeGb: 2000, idleMinutes: 1440, ttlHours: 72,
    });
    const budget = { month: "2026-12", capEur: 100_000, spentEur: 99_999.99, leftEur: 0.01, forecastEur: 999_999.99, level: "capped" };
    apiGet.mockResolvedValueOnce({ machines: Array.from({ length: 10 }, (_, i) => ec2(i)), budget });
    const text = ((await harness().call("coding_machine_list", {})) as { text: string }).text;
    const [, ...rest] = text.split("\n");
    const rows = JSON.parse(rest.join("\n")) as { name: string }[];
    expect(rows.map((r) => r.name)).toEqual(Array.from({ length: 10 }, (_, i) => ec2(i).name));
  });

  it("answers every tool's machines_off with the same CONFLICT and its next step, never to retry", async () => {
    const off = () => new ApiError(409, JSON.stringify({ error: "Remote machines are off on this ClawBox.", kind: "machines_off" }));
    // The list, and the list the removal reads its machine's id from.
    apiGet.mockRejectedValueOnce(off()).mockRejectedValueOnce(off());
    apiPost.mockRejectedValueOnce(off()).mockRejectedValueOnce(off());
    const outs = [
      await harness().call("coding_machine_list", {}),
      await harness().call("coding_machine_add", { kind: "ssh", name: "build-pc", host: "203.0.113.10", user: "dev", private_key: PRIVATE_KEY }),
      await harness().call("coding_machine_test", { machine: "build-pc" }),
      await harness().call("coding_machine_remove", { machine: "build-pc" }),
    ];
    for (const out of outs) {
      expect(out).toMatchObject({ isError: true, error: { code: "CONFLICT", message: "Remote machines are off on this ClawBox." } });
      expect((out as { error: { next: string } }).error.next).toMatch(/^Do not retry it\. .*turns on Remote machines in Settings -> Coding Agent/);
    }
  });

  it("reports a test in one line", async () => {
    apiPost.mockResolvedValueOnce({ test: { ...SSH_VIEW.lastTest, ok: false, failure: "host_key_changed" }, message: "203.0.113.10:22 no longer presents the host key saved for \"build-pc\"." });
    const out = await harness().call("coding_machine_test", { machine: "build-pc" });
    expect(apiPost).toHaveBeenCalledWith("/setup-api/coding-agent/machines/test", { id: "build-pc" }, expect.anything());
    expect((out as { text: string }).text).toMatch(/^FAILED: .*no longer presents the host key/);
  });
});
