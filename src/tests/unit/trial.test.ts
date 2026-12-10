/**
 * The box side of a trial claim (TASK-3117): what the web server trusts as a
 * claim, and what applying it stores.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/config-store", () => ({
  get: vi.fn(async (key: string) => store.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    store.set(key, value);
  }),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    }
  }),
}));

import {
  TRIAL_LOGIN_MAX_LIFETIME_MS,
  TRIAL_PASSWORD_PENDING_KEY,
  TRIAL_RECORD_KEY,
  applyTrialClaim,
  isTrialBox,
  trialPasswordPending,
  parseTrialClaim,
  readTrialBoxTunnelFile,
  readTrialClaimFile,
  sha256Hex,
} from "@/lib/trial";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const TOKEN = "t".repeat(43);

function raw(extra: Record<string, unknown> = {}) {
  return {
    claimId: "claim_1",
    journeyId: "journey_1",
    loginToken: TOKEN,
    loginTokenExpiresAt: new Date(NOW + 15 * 60_000).toISOString(),
    portalUrl: "https://portal.example",
    owner: { name: "Ada", email: "ada@example.com" },
    clawaiToken: "claw_abcdefghijkl",
    clawaiTier: "pro",
    ...extra,
  };
}

beforeEach(() => store.clear());
afterEach(() => vi.restoreAllMocks());

describe("isTrialBox", () => {
  it("is a stat of /etc/clawbox/trial.env, never a read", async () => {
    const stat = vi.spyOn(fsp, "stat").mockResolvedValueOnce({} as fs.Stats);
    const read = vi.spyOn(fsp, "readFile");
    await expect(isTrialBox()).resolves.toBe(true);
    expect(stat).toHaveBeenCalledWith("/etc/clawbox/trial.env");
    stat.mockRejectedValueOnce(Object.assign(new Error("no"), { code: "ENOENT" }));
    await expect(isTrialBox()).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("trialPasswordPending", () => {
  it("lasts from the claim until the owner's first password of their own", async () => {
    const stat = vi.spyOn(fsp, "stat").mockResolvedValue({} as fs.Stats);
    store.set(TRIAL_RECORD_KEY, { claimId: "c", journeyId: "j", claimedAt: new Date(NOW).toISOString(), loginTokenSha256: "0".repeat(64), loginTokenExpiresAt: new Date(NOW + 1).toISOString(), portalUrl: "https://p.example" });
    store.set(TRIAL_PASSWORD_PENDING_KEY, true);
    // The image's random password was recorded before the claim.
    store.set("password_configured_at", new Date(NOW - 86_400_000).toISOString());
    await expect(trialPasswordPending()).resolves.toBe(true);
    store.set("password_configured_at", new Date(NOW + 60_000).toISOString());
    await expect(trialPasswordPending()).resolves.toBe(false);
    store.delete("password_configured_at");
    store.delete(TRIAL_PASSWORD_PENDING_KEY);
    await expect(trialPasswordPending()).resolves.toBe(false);
    store.set(TRIAL_PASSWORD_PENDING_KEY, true);
    stat.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    await expect(trialPasswordPending()).resolves.toBe(false);
  });
});

describe("parseTrialClaim", () => {
  it("keeps a valid claim and cuts a long-lived login link to a day", () => {
    expect(parseTrialClaim(raw(), NOW)).toEqual({ ...raw(), portalUrl: "https://portal.example" });
    const long = parseTrialClaim(raw({ loginTokenExpiresAt: new Date(NOW + 7 * 86_400_000).toISOString() }), NOW);
    expect(Date.parse(long!.loginTokenExpiresAt)).toBe(NOW + TRIAL_LOGIN_MAX_LIFETIME_MS);
  });

  it("refuses what the box will not apply", () => {
    for (const bad of [
      raw({ claimId: "a/b" }),
      raw({ journeyId: "" }),
      raw({ loginToken: "short" }),
      raw({ loginTokenExpiresAt: new Date(NOW).toISOString() }),
      raw({ portalUrl: "http://portal.example" }),
      raw({ portalUrl: undefined }),
      raw({ clawaiToken: "sk-ant-not-ours" }),
      null,
      "claim",
    ]) {
      expect(parseTrialClaim(bad, NOW)).toBeNull();
    }
  });

  it("records the owner's locale the claim carries", () => {
    expect(parseTrialClaim(raw({ owner: { name: "Ada", email: "ada@example.com", locale: "de" } }), NOW)?.owner)
      .toEqual({ name: "Ada", email: "ada@example.com", locale: "de" });
    expect(parseTrialClaim(raw({ owner: { name: "Ada", locale: "de; DROP" } }), NOW)?.owner).toEqual({ name: "Ada" });
  });

  it("keeps ClawKeep's own token and refuses a malformed one as it does ClawBox AI's (TASK-3381)", () => {
    const keep = "claw_trialclawkeepplaceholder01";
    expect(parseTrialClaim(raw({ clawkeepToken: keep }), NOW)).toEqual({ ...raw(), clawkeepToken: keep });
    for (const none of [undefined, null, ""]) {
      expect(parseTrialClaim(raw({ clawkeepToken: none }), NOW)).not.toHaveProperty("clawkeepToken");
    }
    // Without ClawBox AI too: the two are separate credentials.
    expect(parseTrialClaim(raw({ clawaiToken: undefined, clawkeepToken: keep }), NOW)?.clawkeepToken).toBe(keep);
    for (const bad of ["sk-not-ours-1234567", "claw_short", `claw_${"a".repeat(20)}/x`, [keep], 12345678]) {
      expect(parseTrialClaim(raw({ clawkeepToken: bad }), NOW)).toBeNull();
    }
  });

  it("drops an unknown tier and an empty owner", () => {
    const c = parseTrialClaim(raw({ clawaiTier: "ultra", owner: { name: " ", email: "nope" } }), NOW);
    expect(c).not.toHaveProperty("clawaiTier");
    expect(c).not.toHaveProperty("owner");
  });
});

describe("readTrialClaimFile", () => {
  let dir: string;
  const uid = process.getuid!();
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "trial-claim-"));
    fs.chmodSync(dir, 0o750);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (body: string, mode = 0o640) => {
    const file = path.join(dir, "claim.json");
    fs.writeFileSync(file, body);
    fs.chmodSync(file, mode);
    return file;
  };

  it("reads the named tunnel the agent handed over, by the same rules", async () => {
    const file = path.join(dir, "box-tunnel.json");
    fs.writeFileSync(file, JSON.stringify({ hostname: "dev-box1.clawbox.tech", token: "eyJhIjoiYmNkZWYiLCJ0IjoiMTIzIn0abcdefghij" }));
    fs.chmodSync(file, 0o640);
    await expect(readTrialBoxTunnelFile(dir, uid)).resolves.toEqual({
      kind: "tunnel", hostname: "dev-box1.clawbox.tech", token: "eyJhIjoiYmNkZWYiLCJ0IjoiMTIzIn0abcdefghij",
    });
    await expect(readTrialBoxTunnelFile(dir, uid + 1)).resolves.toEqual({ kind: "untrusted" });
    fs.writeFileSync(file, JSON.stringify({ hostname: "evil.example", token: "eyJhIjoiYmNkZWYiLCJ0IjoiMTIzIn0abcdefghij" }));
    await expect(readTrialBoxTunnelFile(dir, uid)).resolves.toEqual({ kind: "invalid" });
  });

  it("reads the claim its owner alone can write", async () => {
    write(JSON.stringify(raw()));
    await expect(readTrialClaimFile(dir, NOW, uid)).resolves.toEqual({ kind: "claim", claim: parseTrialClaim(raw(), NOW) });
  });

  it("says when there is none", async () => {
    await expect(readTrialClaimFile(dir, NOW, uid)).resolves.toEqual({ kind: "none" });
    await expect(readTrialClaimFile(path.join(dir, "missing"), NOW, uid)).resolves.toEqual({ kind: "none" });
  });

  it("trusts nothing the clawbox account could have written or redirected", async () => {
    write(JSON.stringify(raw()));
    // Another owner (the clawbox account, when the expected owner is root).
    await expect(readTrialClaimFile(dir, NOW, uid + 1)).resolves.toEqual({ kind: "untrusted" });
    // Writable by the group or the world.
    fs.chmodSync(path.join(dir, "claim.json"), 0o660);
    await expect(readTrialClaimFile(dir, NOW, uid)).resolves.toEqual({ kind: "untrusted" });
    fs.chmodSync(path.join(dir, "claim.json"), 0o640);
    fs.chmodSync(dir, 0o770);
    await expect(readTrialClaimFile(dir, NOW, uid)).resolves.toEqual({ kind: "untrusted" });
    fs.chmodSync(dir, 0o750);
    // A link in place of the file.
    const real = path.join(dir, "real.json");
    fs.renameSync(path.join(dir, "claim.json"), real);
    fs.symlinkSync(real, path.join(dir, "claim.json"));
    await expect(readTrialClaimFile(dir, NOW, uid)).resolves.toEqual({ kind: "untrusted" });
  });

  it("refuses a malformed, oversized or expired claim", async () => {
    write("{not json");
    await expect(readTrialClaimFile(dir, NOW, uid)).resolves.toEqual({ kind: "invalid" });
    write(JSON.stringify({ ...raw(), pad: "x".repeat(20_000) }));
    await expect(readTrialClaimFile(dir, NOW, uid)).resolves.toEqual({ kind: "invalid" });
    write(JSON.stringify(raw()));
    await expect(readTrialClaimFile(dir, NOW + 60 * 60_000, uid)).resolves.toEqual({ kind: "invalid" });
  });
});

describe("applyTrialClaim", () => {
  it("stores who claimed the box and the token's digest, never the token", async () => {
    const claim = parseTrialClaim(raw(), NOW)!;
    const r = await applyTrialClaim(claim, NOW);
    expect(r).toMatchObject({ ok: true, already: false });
    expect(store.get(TRIAL_RECORD_KEY)).toEqual({
      claimId: "claim_1",
      journeyId: "journey_1",
      claimedAt: new Date(NOW).toISOString(),
      loginTokenSha256: createHash("sha256").update(TOKEN).digest("hex"),
      loginTokenExpiresAt: claim.loginTokenExpiresAt,
      owner: { name: "Ada", email: "ada@example.com" },
      portalUrl: "https://portal.example",
    });
    expect(store.get(TRIAL_PASSWORD_PENDING_KEY)).toBe(true);
    const everything = JSON.stringify([...store.entries()]);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain("claw_abcdefghijkl");
    expect(sha256Hex(TOKEN)).toBe((store.get(TRIAL_RECORD_KEY) as { loginTokenSha256: string }).loginTokenSha256);
  });

  it("never writes ClawKeep's token to the record or the store (TASK-3381)", async () => {
    const keep = "claw_trialclawkeepplaceholder01";
    await applyTrialClaim(parseTrialClaim(raw({ clawkeepToken: keep }), NOW)!, NOW);
    expect(store.get(TRIAL_RECORD_KEY)).not.toHaveProperty("clawkeepToken");
    expect(JSON.stringify([...store.entries()])).not.toContain(keep);
  });

  it("answers the same claim twice the same way and refuses another", async () => {
    const claim = parseTrialClaim(raw(), NOW)!;
    await applyTrialClaim(claim, NOW);
    const before = JSON.stringify([...store.entries()]);
    await expect(applyTrialClaim(claim, NOW + 5)).resolves.toMatchObject({ ok: true, already: true });
    await expect(applyTrialClaim(parseTrialClaim(raw({ claimId: "claim_2" }), NOW)!, NOW)).resolves.toEqual({ ok: false, code: "already_claimed" });
    expect(JSON.stringify([...store.entries()])).toBe(before);
  });

  it("applies one of two claims that race", async () => {
    const results = await Promise.all([
      applyTrialClaim(parseTrialClaim(raw({ claimId: "claim_a" }), NOW)!, NOW),
      applyTrialClaim(parseTrialClaim(raw({ claimId: "claim_b" }), NOW)!, NOW),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: "already_claimed" }]);
  });
});
