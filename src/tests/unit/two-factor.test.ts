import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";

// Two-factor sign-in (TASK-3114): the TOTP maths against RFC 6238's own
// vectors, and the file that is the whole state.

const dataDir = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const nodeFs = require("fs") as typeof import("fs");
  const nodeOs = require("os") as typeof import("os");
  const nodePath = require("path") as typeof import("path");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "clawbox-2fa-unit-"));
});

vi.mock("@/lib/config-store", () => ({ DATA_DIR: dataDir }));
const sync = vi.hoisted(() => ({ calls: [] as string[], fail: false }));
vi.mock("@/lib/voice-output-store", async (original) => {
  const real = await original<typeof import("@/lib/voice-output-store")>();
  return {
    ...real,
    syncDirectory: async (dir: string) => {
      sync.calls.push(dir);
      if (sync.fail) throw Object.assign(new Error("EIO"), { code: "EIO" });
      await real.syncDirectory(dir);
    },
  };
});

import {
  base32Decode,
  base32Encode,
  beginSetup,
  checkSecondFactor,
  confirmSetup,
  hotp,
  readTwoFactor,
  totp,
  twoFactorOffCommand,
  twoFactorPath,
} from "@/lib/two-factor";

const FILE = path.join(dataDir, "two-factor.json");
// A placeholder key for the tests, never a real one.
const SECRET = base32Encode(Buffer.from("placeholder-key-0001"));
const KEY = base32Decode(SECRET);
const T0 = 1_766_400_000_000; // a step boundary: 1766400000 / 30 is whole

function sha(code: string): string {
  return crypto.createHash("sha256").update(code).digest("hex");
}

function writeOn(extra: Partial<{ lastStep: number; recovery: string[] }> = {}): void {
  fs.writeFileSync(FILE, JSON.stringify({ v: 1, secret: SECRET, lastStep: 0, recovery: [sha("abcde12345")], enabledAt: "", ...extra }), { mode: 0o600 });
}

beforeEach(() => {
  fs.rmSync(FILE, { force: true });
});

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("TOTP (RFC 6238 appendix B)", () => {
  const sha1Key = Buffer.from("12345678901234567890");
  const sha256Key = Buffer.from("12345678901234567890123456789012");
  const sha512Key = Buffer.from("1234567890123456789012345678901234567890123456789012345678901234");
  const vectors: Array<[number, string, string, string]> = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ];
  it.each(vectors)("T=%i", (seconds, s1, s256, s512) => {
    expect(totp(sha1Key, seconds * 1000, 8, "sha1")).toBe(s1);
    expect(totp(sha256Key, seconds * 1000, 8, "sha256")).toBe(s256);
    expect(totp(sha512Key, seconds * 1000, 8, "sha512")).toBe(s512);
  });

  it("is RFC 4226's HOTP underneath (appendix D, 6 digits)", () => {
    expect([0, 1, 2, 9].map((c) => hotp(sha1Key, c))).toEqual(["755224", "287082", "359152", "520489"]);
  });

  it("round-trips the base32 key the QR code carries", () => {
    const raw = crypto.randomBytes(20);
    expect(base32Decode(base32Encode(raw)).equals(raw)).toBe(true);
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
  });
});

describe("checkSecondFactor", () => {
  it("is off when there is no file, and off is the only answer that skips the code", async () => {
    expect(await readTwoFactor()).toEqual({ state: "off" });
    expect(await checkSecondFactor("123456", T0)).toBe("off");
  });

  it("accepts the current step and one either side, never two away", async () => {
    for (const offset of [-1, 0, 1]) {
      writeOn();
      expect(await checkSecondFactor(totp(KEY, T0 + offset * 30_000), T0)).toBe("totp");
    }
    for (const offset of [-2, 2]) {
      writeOn();
      expect(await checkSecondFactor(totp(KEY, T0 + offset * 30_000), T0)).toBe("bad");
    }
  });

  it("refuses the same step twice, and an older step after a newer one", async () => {
    writeOn();
    const code = totp(KEY, T0);
    expect(await checkSecondFactor(code, T0)).toBe("totp");
    expect(await checkSecondFactor(code, T0 + 1000)).toBe("bad");
    expect(await checkSecondFactor(totp(KEY, T0 - 30_000), T0 + 1000)).toBe("bad");
    expect(await checkSecondFactor(totp(KEY, T0 + 30_000), T0 + 30_000)).toBe("totp");
  });

  it("lets only one of two simultaneous requests spend a code", async () => {
    writeOn();
    const code = totp(KEY, T0);
    const results = await Promise.all([checkSecondFactor(code, T0), checkSecondFactor(code, T0)]);
    expect(results.sort()).toEqual(["bad", "totp"]);
  });

  it("takes a recovery code once, however it is typed", async () => {
    writeOn();
    expect(await checkSecondFactor("ABCDE-12345", T0)).toBe("recovery");
    expect(await checkSecondFactor("abcde12345", T0)).toBe("bad");
    const state = JSON.parse(fs.readFileSync(FILE, "utf-8"));
    expect(state.recovery).toEqual([]);
  });

  it("calls a file it cannot parse unreadable, never off", async () => {
    for (const body of ["", "{", "null", JSON.stringify({ v: 1, secret: "!!", lastStep: 0, recovery: [] }), JSON.stringify({ v: 1, secret: SECRET, recovery: [] })]) {
      fs.writeFileSync(FILE, body);
      expect(await readTwoFactor()).toEqual({ state: "unreadable" });
      expect(await checkSecondFactor(totp(KEY, T0), T0)).toBe("unreadable");
    }
  });

  // Root writes through any mode: the read-only directory is the test's only lever.
  it.skipIf(process.getuid?.() === 0)("accepts no code it cannot mark used", async () => {
    writeOn();
    const before = fs.readFileSync(FILE, "utf-8");
    fs.chmodSync(dataDir, 0o500);
    try {
      expect(await checkSecondFactor(totp(KEY, T0), T0)).toBe("write_failed");
    } finally {
      fs.chmodSync(dataDir, 0o700);
    }
    expect(fs.readFileSync(FILE, "utf-8")).toBe(before);
  });

  it("turning off spends the code and removes the file in one turn, so a second request finds it off", async () => {
    writeOn();
    expect(await checkSecondFactor("zzzzz-zzzzz", T0, true)).toBe("bad");
    expect(fs.existsSync(FILE)).toBe(true);
    const results = await Promise.all([checkSecondFactor(totp(KEY, T0), T0, true), checkSecondFactor("abcde-12345", T0, true)]);
    expect(results).toEqual(["totp", "off"]);
    expect(fs.existsSync(FILE)).toBe(false);
  });

  it("calls a file it cannot open unreadable", async () => {
    fs.mkdirSync(FILE);
    try {
      expect(await readTwoFactor()).toEqual({ state: "unreadable" });
    } finally {
      fs.rmSync(FILE, { recursive: true, force: true });
    }
  });
});

describe("setup", () => {
  it("turns on only after one right code, stores hashes in a 0600 file, and hands out working recovery codes", async () => {
    const { secret, uri } = beginSetup("clawbox", 0, T0);
    expect(uri).toMatch(/^otpauth:\/\/totp\/ClawBox%3Aclawbox%40.+\?secret=[A-Z2-7]+&issuer=ClawBox&algorithm=SHA1&digits=6&period=30$/);
    expect(uri).toContain(`secret=${secret}`);
    expect(await readTwoFactor()).toEqual({ state: "off" });

    expect(await confirmSetup("000000", 0, T0)).toEqual({ ok: false, code: "bad_code" });
    expect(await readTwoFactor()).toEqual({ state: "off" });

    const done = await confirmSetup(totp(base32Decode(secret), T0), 0, T0);
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.recoveryCodes).toHaveLength(10);
    expect(new Set(done.recoveryCodes).size).toBe(10);
    expect((fs.statSync(FILE).mode & 0o777).toString(8)).toBe("600");
    const raw = fs.readFileSync(FILE, "utf-8");
    for (const c of done.recoveryCodes) expect(raw).not.toContain(c);

    // The setup code's step is spent; the recovery codes work, once.
    expect(await checkSecondFactor(totp(base32Decode(secret), T0), T0)).toBe("bad");
    expect(await checkSecondFactor(done.recoveryCodes[3], T0)).toBe("recovery");
    expect(await checkSecondFactor(done.recoveryCodes[3], T0)).toBe("bad");
    // A second setup cannot replace a key that is on.
    beginSetup("clawbox", 0, T0);
    expect(await confirmSetup(totp(base32Decode(secret), T0), 0, T0)).toEqual({ ok: false, code: "already_on" });
  });

  it("expires a setup nobody finished", async () => {
    const { secret } = beginSetup("clawbox", 0, T0);
    const later = T0 + 11 * 60_000;
    expect(await confirmSetup(totp(base32Decode(secret), later), 0, later)).toEqual({ ok: false, code: "no_setup" });
  });

  it("names the one file that is the state in the on-box command", () => {
    expect(twoFactorOffCommand()).toBe(`sudo rm -f ${twoFactorPath()}`);
    expect(twoFactorPath()).toBe(FILE);
  });

  async function turnOn(at: number) {
    const { secret } = beginSetup("clawbox", 0, at);
    const done = await confirmSetup(totp(base32Decode(secret), at), 0, at);
    if (!done.ok) throw new Error(done.code);
    return { secret, ...done };
  }

  it("undoes only the setup it turned on, also after a code of it was spent", async () => {
    const first = await turnOn(T0);
    expect(await checkSecondFactor(first.recoveryCodes[0], T0)).toBe("recovery");
    expect(await first.undo()).toBe("off");
    expect(fs.existsSync(FILE)).toBe(false);

    const second = await turnOn(T0);
    expect(await checkSecondFactor(second.recoveryCodes[0], T0, true)).toBe("recovery");
    const third = await turnOn(T0);
    const before = fs.readFileSync(FILE, "utf-8");
    expect(await second.undo()).toBe("replaced");
    expect(fs.readFileSync(FILE, "utf-8")).toBe(before);
    expect(await checkSecondFactor(third.recoveryCodes[0], T0)).toBe("recovery");
  });

  it("does not undo what it cannot read, nor a setup started since", async () => {
    const first = await turnOn(T0);
    fs.writeFileSync(FILE, "garbage");
    await expect(first.undo()).rejects.toThrow();
    expect(fs.existsSync(FILE)).toBe(true);
    fs.rmSync(FILE);
    const { secret } = beginSetup("clawbox", 0, T0);
    expect(await first.undo()).toBe("off");
    expect((await confirmSetup(totp(base32Decode(secret), T0), 0, T0)).ok).toBe(true);
  });
});

describe("a power cut", () => {
  afterEach(() => {
    sync.fail = false;
  });

  it("syncs the directory after each write and removal, and takes no code whose use it could not sync", async () => {
    writeOn();
    sync.calls.length = 0;
    expect(await checkSecondFactor(totp(KEY, T0), T0)).toBe("totp");
    expect(await checkSecondFactor("abcde12345", T0, true)).toBe("recovery");
    expect(sync.calls).toEqual([dataDir, dataDir]);

    sync.fail = true;
    writeOn();
    expect(await checkSecondFactor(totp(KEY, T0), T0)).toBe("write_failed");
  });

  it("says off, not still on, when the file is gone and only the sync failed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    writeOn();
    sync.fail = true;
    expect(await checkSecondFactor(totp(KEY, T0), T0, true)).toBe("totp");
    expect(await readTwoFactor()).toEqual({ state: "off" });

    sync.fail = false;
    const { secret } = beginSetup("clawbox", 0, T0);
    const done = await confirmSetup(totp(base32Decode(secret), T0), 0, T0);
    if (!done.ok) throw new Error(done.code);
    sync.fail = true;
    expect(await done.undo()).toBe("off");
    expect(await readTwoFactor()).toEqual({ state: "off" });
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it("stays off when a turn-on landed but could not be synced", async () => {
    sync.fail = true;
    sync.calls.length = 0;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { secret } = beginSetup("clawbox", 0, T0);
    expect(await confirmSetup(totp(base32Decode(secret), T0), 0, T0)).toEqual({ ok: false, code: "write_failed" });
    expect(await readTwoFactor()).toEqual({ state: "off" });
    // The removal is synced as well as the write.
    expect(sync.calls).toEqual([dataDir, dataDir]);
    log.mockRestore();
  });

  it("is on, with its codes, when a turn-on that could not be synced cannot be removed either", async () => {
    sync.fail = true;
    const rm = vi.spyOn(fsp, "rm").mockRejectedValue(Object.assign(new Error("EROFS"), { code: "EROFS" }));
    const { secret } = beginSetup("clawbox", 0, T0);
    const done = await confirmSetup(totp(base32Decode(secret), T0), 0, T0);
    rm.mockRestore();
    sync.fail = false;
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect((await readTwoFactor()).state).toBe("on");
    expect(await checkSecondFactor(done.recoveryCodes[0], T0)).toBe("recovery");
  });
});

