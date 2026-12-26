/**
 * The owner's secret store: the crypto, the file, and what a run is handed.
 *
 * The properties under test are the ones the feature would be worthless
 * without:
 *
 *  1. A VALUE NEVER SITS IN CLEARTEXT. `data/secrets.json` must not contain the
 *     bytes the owner typed, under any key, and the round trip through the
 *     cipher must give them back exactly.
 *  2. THE FILE IS 0600, and stays 0600 across a rewrite.
 *  3. THE LABEL IS BOUND. A row edited to name another scope or another
 *     variable does not open — the AAD is the whole point of using GCM here.
 *  4. INJECTION IS GATED THREE TIMES: the owner's switch, the entry's tick, and
 *     the scope. All three must be open, and the scope must actually separate
 *     one project from another.
 *  5. THE DEVICE'S OWN NAMES ARE REFUSED. An entry called `PATH`,
 *     `LD_PRELOAD` or `CLAUDE_DS_PROVIDER` would be a way to change what a run
 *     runs or which account pays for it, so it cannot be stored at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

const configGet = vi.hoisted(() => vi.fn());
const configSet = vi.hoisted(() => vi.fn());

let root = "";
let dataDir = "";
let restoreEnv: () => void;
let store: typeof import("@/lib/project-secrets");

/** The session secret the key is derived from, written where auth.ts looks. */
const SESSION_SECRET = "5b".repeat(32);

const TOKEN = "vrc_live_9Q3k2Zx7pLmN4tR8sW1yB6dF0hJ5aC";

function secretsPath(): string {
  return path.join(dataDir, "secrets.json");
}

function fileText(): string {
  return fs.readFileSync(secretsPath(), "utf-8");
}

function mode(): string {
  return (fs.statSync(secretsPath()).mode & 0o777).toString(8);
}

/** The stored rows, as the module wrote them. */
function rows(): Record<string, unknown>[] {
  return JSON.parse(fileText()) as Record<string, unknown>[];
}

beforeEach(async () => {
  restoreEnv = saveEnv("CLAWBOX_ROOT", "SESSION_SECRET", "NODE_ENV");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-secrets-")));
  dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  // getOrCreateSecret reads data/.session-secret and creates it if it is not
  // there. Written so the key is stable across the module reloads below.
  fs.writeFileSync(path.join(dataDir, ".session-secret"), SESSION_SECRET, { mode: 0o600 });
  process.env.CLAWBOX_ROOT = root;
  // The store reads the FILE deliberately, never SESSION_SECRET — an operator
  // override that came and went would make every stored value unreadable. This
  // sets it to something ELSE, which is the assertion.
  process.env.SESSION_SECRET = "ff".repeat(32);

  vi.resetModules();
  configGet.mockReset().mockResolvedValue(undefined);
  configSet.mockReset().mockResolvedValue(undefined);
  vi.doMock("@/lib/config-store", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/config-store")>()),
    get: configGet,
    set: configSet,
  }));
  store = await import("@/lib/project-secrets");
  store._resetSecretKeyCacheForTests();
});

afterEach(() => {
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
  vi.doUnmock("@/lib/config-store");
});

/** The owner's switch, which `resolveSecretsForRun` reads first. */
function switchOn(on: boolean): void {
  configGet.mockImplementation(async (key: string) => (key === store.SECRET_INJECT_CONFIG_KEY ? on : undefined));
}

describe("what reaches the disk", () => {
  it("keeps no cleartext, and gives the value back exactly", async () => {
    await store.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, inject: true });

    // THE headline assertion: the bytes the owner typed are not in the file,
    // under any key and in no encoding this store uses.
    const text = fileText();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(Buffer.from(TOKEN, "utf8").toString("base64"));

    // …and the only way out is a run's environment.
    switchOn(true);
    const resolved = await store.resolveSecretsForRun({ project: null });
    expect(resolved.env).toEqual({ DEPLOY_TOKEN: TOKEN });
    expect(resolved.names).toEqual(["DEPLOY_TOKEN"]);
    expect(resolved.unreadable).toEqual([]);
  });

  it("writes 0600, and still 0600 after a rewrite", async () => {
    await store.setSecret({ name: "A_TOKEN", value: TOKEN, scope: store.BOX_SCOPE });
    expect(mode()).toBe("600");
    await store.setSecret({ name: "B_TOKEN", value: "another-long-enough-value", scope: store.BOX_SCOPE });
    expect(mode()).toBe("600");
    expect(rows()).toHaveLength(2);
  });

  it("gives each entry its own IV, so two rows holding the same value do not match", async () => {
    await store.setSecret({ name: "ONE", value: TOKEN, scope: store.BOX_SCOPE });
    await store.setSecret({ name: "TWO", value: TOKEN, scope: store.BOX_SCOPE });
    const [a, b] = rows();
    expect(a.iv).not.toBe(b.iv);
    // The ciphertexts differ too — which is what the IV buys. Equal
    // ciphertexts would tell a reader of the file that the two rows are the
    // same credential without opening either.
    expect(a.value).not.toBe(b.value);
  });

  it("never puts a value in a view, however the list is read", async () => {
    await store.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, inject: true });
    const list = await store.listSecrets();
    expect(JSON.stringify(list)).not.toContain(TOKEN);
    expect(list[0]).toMatchObject({ name: "DEPLOY_TOKEN", scope: store.BOX_SCOPE, inject: true, readable: true });
  });

  it("does not lose the owner's list when a save follows an unreadable store", async () => {
    await store.setSecret({ name: "KEEP_ME", value: TOKEN, scope: store.BOX_SCOPE });
    fs.writeFileSync(secretsPath(), "{ not json");
    // Refused, not read as empty: read-as-empty would be written back empty by
    // the next save, taking the list with it.
    await expect(store.setSecret({ name: "NEW_ONE", value: TOKEN, scope: store.BOX_SCOPE }))
      .rejects.toMatchObject({ code: "store_unreadable" });
    expect(fileText()).toBe("{ not json");
  });
});

describe("the label is bound to the row", () => {
  it("refuses to open a row moved to another scope", async () => {
    await store.setSecret({ name: "SHOP_TOKEN", value: TOKEN, scope: "shop", inject: true });
    const edited = rows();
    edited[0].scope = "other";
    fs.writeFileSync(secretsPath(), JSON.stringify(edited));
    store._resetSecretKeyCacheForTests();

    switchOn(true);
    const resolved = await store.resolveSecretsForRun({ project: "other" });
    expect(resolved.env).toEqual({});
    expect(resolved.unreadable).toEqual(["SHOP_TOKEN"]);
    // The list still shows it, so the owner can save the value again.
    expect(await store.listSecrets()).toMatchObject([{ name: "SHOP_TOKEN", readable: false }]);
  });

  it("refuses to open a row renamed to another variable", async () => {
    await store.setSecret({ name: "REAL_NAME", value: TOKEN, scope: store.BOX_SCOPE, inject: true });
    const edited = rows();
    edited[0].name = "OTHER_NAME";
    fs.writeFileSync(secretsPath(), JSON.stringify(edited));
    store._resetSecretKeyCacheForTests();

    switchOn(true);
    expect((await store.resolveSecretsForRun({ project: null })).env).toEqual({});
  });

  it("reports a row sealed under another box's key as unreadable, not as corrupt", async () => {
    await store.setSecret({ name: "OLD_BOX", value: TOKEN, scope: store.BOX_SCOPE, inject: true });
    // What a factory reset leaves behind: the store, and a new session secret.
    fs.writeFileSync(path.join(dataDir, ".session-secret"), "a1".repeat(32), { mode: 0o600 });
    store._resetSecretKeyCacheForTests();

    expect(await store.listSecrets()).toMatchObject([{ name: "OLD_BOX", readable: false }]);
    switchOn(true);
    expect((await store.resolveSecretsForRun({ project: null })).unreadable).toEqual(["OLD_BOX"]);
  });
});

describe("what a run is given", () => {
  beforeEach(async () => {
    await store.setSecret({ name: "BOX_WIDE", value: "box-scope-value-long-enough", scope: store.BOX_SCOPE, inject: true });
    await store.setSecret({ name: "SHOP_ONLY", value: "shop-scope-value-long-enough", scope: "shop", inject: true });
    await store.setSecret({ name: "NOT_TICKED", value: "untick-scope-value-long-enough", scope: store.BOX_SCOPE, inject: false });
  });

  it("gives a run nothing at all while the owner's switch is off", async () => {
    switchOn(false);
    expect(await store.resolveSecretsForRun({ project: "shop" })).toEqual({ env: {}, names: [], unreadable: [], scopes: {}, expiresAt: {}, claimed: [] });
  });

  it("gives a run nothing while the switch has never been answered", async () => {
    // Absent, not false: a box that has never been asked must not have said yes.
    configGet.mockResolvedValue(undefined);
    expect((await store.resolveSecretsForRun({ project: "shop" })).names).toEqual([]);
  });

  it("gives the box scope plus its own project, and no other project's", async () => {
    switchOn(true);
    const shop = await store.resolveSecretsForRun({ project: "shop" });
    expect(Object.keys(shop.env).sort()).toEqual(["BOX_WIDE", "SHOP_ONLY"]);

    const other = await store.resolveSecretsForRun({ project: "warehouse" });
    expect(Object.keys(other.env)).toEqual(["BOX_WIDE"]);
  });

  it("gives a run in no project the box scope alone", async () => {
    switchOn(true);
    expect(Object.keys((await store.resolveSecretsForRun({ project: null })).env)).toEqual(["BOX_WIDE"]);
  });

  it("leaves an un-ticked entry out, however it is scoped", async () => {
    switchOn(true);
    const resolved = await store.resolveSecretsForRun({ project: "shop" });
    expect(resolved.env).not.toHaveProperty("NOT_TICKED");
  });

  it("lets a project's entry win over a box-wide one of the same name", async () => {
    await store.setSecret({ name: "STRIPE_KEY", value: "box-level-stripe-key-value", scope: store.BOX_SCOPE, inject: true });
    await store.setSecret({ name: "STRIPE_KEY", value: "shop-level-stripe-key-value", scope: "shop", inject: true });
    switchOn(true);
    expect((await store.resolveSecretsForRun({ project: "shop" })).env.STRIPE_KEY).toBe("shop-level-stripe-key-value");
    expect((await store.resolveSecretsForRun({ project: "warehouse" })).env.STRIPE_KEY).toBe("box-level-stripe-key-value");
  });

  it("keeps a project ACTUALLY CALLED box apart from the box scope", async () => {
    // The hole this closes: with the plain word `box` as the sentinel, a secret
    // saved for a project of that name was stored as box-wide and handed to
    // every run on the device. `BOX_SCOPE` is outside the project alphabet, so
    // the two cannot collide.
    expect(store.BOX_SCOPE).not.toMatch(store.SECRET_SCOPE_RE);
    await store.setSecret({ name: "BOXPROJ_KEY", value: "a-project-called-box-value", scope: "box", inject: true });
    switchOn(true);
    // The project named "box" gets it…
    expect((await store.resolveSecretsForRun({ project: "box" })).env).toHaveProperty("BOXPROJ_KEY");
    // …and nobody else does, which is the whole point.
    expect((await store.resolveSecretsForRun({ project: "shop" })).env).not.toHaveProperty("BOXPROJ_KEY");
    expect((await store.resolveSecretsForRun({ project: null })).env).not.toHaveProperty("BOXPROJ_KEY");
  });

  it("hands over NOTHING for a name whose project override cannot be opened", async () => {
    // Not the box-wide value: the owner chose a different credential for this
    // project, and handing over the general one silently would be the worst of
    // the three possible answers.
    await store.setSecret({ name: "STRIPE_KEY", value: "box-level-stripe-key-value", scope: store.BOX_SCOPE, inject: true });
    await store.setSecret({ name: "STRIPE_KEY", value: "shop-level-stripe-key-value", scope: "shop", inject: true });
    const edited = rows();
    // The project row, sealed under a key this box does not have.
    const at = edited.findIndex((r) => r.name === "STRIPE_KEY" && r.scope === "shop");
    edited[at].keyId = "0".repeat(16);
    edited[at].tag = Buffer.alloc(16).toString("base64");
    fs.writeFileSync(secretsPath(), JSON.stringify(edited));
    store._resetSecretKeyCacheForTests();

    switchOn(true);
    const resolved = await store.resolveSecretsForRun({ project: "shop" });
    expect(resolved.env).not.toHaveProperty("STRIPE_KEY");
    expect(resolved.unreadable).toEqual(["STRIPE_KEY"]);
    // Another project is unaffected: its runs get the box-wide value.
    expect((await store.resolveSecretsForRun({ project: "warehouse" })).env.STRIPE_KEY).toBe("box-level-stripe-key-value");
  });

  it("does not report a box-wide row it cannot open when the project's own row opens", async () => {
    await store.setSecret({ name: "STRIPE_KEY", value: "box-level-stripe-key-value", scope: store.BOX_SCOPE, inject: true });
    await store.setSecret({ name: "STRIPE_KEY", value: "shop-level-stripe-key-value", scope: "shop", inject: true });
    const edited = rows();
    const at = edited.findIndex((r) => r.name === "STRIPE_KEY" && r.scope === store.BOX_SCOPE);
    edited[at].keyId = "0".repeat(16);
    edited[at].tag = Buffer.alloc(16).toString("base64");
    fs.writeFileSync(secretsPath(), JSON.stringify(edited));
    store._resetSecretKeyCacheForTests();

    switchOn(true);
    const resolved = await store.resolveSecretsForRun({ project: "shop" });
    expect(resolved.env.STRIPE_KEY).toBe("shop-level-stripe-key-value");
    // Nothing is wrong from this run's point of view, so nothing is reported.
    expect(resolved.unreadable).toEqual([]);
  });

  it("answers nothing rather than throwing when the store cannot be read", async () => {
    // A damaged store must not fail the run: the names on the record are what
    // tells the owner a credential did not arrive.
    fs.writeFileSync(secretsPath(), "{ not json");
    switchOn(true);
    expect(await store.resolveSecretsForRun({ project: "shop" })).toEqual({ env: {}, names: [], unreadable: [], scopes: {}, expiresAt: {}, claimed: [] });
  });

  it("re-checks the name on the way out, so an older build's row cannot reach a run", async () => {
    // Hand-written the way a store from a build with a shorter reserved list
    // would look. `setSecret` would refuse this name; the resolve must too.
    const edited = rows();
    edited.push({ ...edited[0], name: "LD_PRELOAD" });
    fs.writeFileSync(secretsPath(), JSON.stringify(edited));
    switchOn(true);
    expect(await store.resolveSecretsForRun({ project: null })).toMatchObject({ env: { BOX_WIDE: expect.any(String) } });
    expect((await store.resolveSecretsForRun({ project: null })).env).not.toHaveProperty("LD_PRELOAD");
  });
});

describe("what may be stored", () => {
  it("refuses a name that is not an environment variable name", async () => {
    for (const name of ["lowercase", "2FA_TOKEN", "HAS-DASH", "HAS SPACE", "", "A".repeat(65)]) {
      await expect(store.setSecret({ name, value: TOKEN })).rejects.toMatchObject({ code: "invalid_name" });
    }
  });

  it("refuses a name the device uses for its own run wiring", async () => {
    // Every one of these is a way to change what a run RUNS or who pays for
    // it, which is why they are refused at the door rather than dropped later.
    for (const name of [
      "PATH", "HOME", "SHELL", "IFS",
      "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "BASH_FUNC_DEPLOY",
      // BASH_ENV is SOURCED by a non-interactive bash before its own body —
      // a way to run code inside the claude-ds wrapper itself.
      "BASH_ENV", "BASHOPTS",
      "NODE_OPTIONS", "PYTHONSTARTUP", "GIT_SSH_COMMAND",
      "CLAUDE_DS_PROVIDER", "CLAUDE_DS_MODEL", "CLAWBOX_RUN_ARTIFACTS_DIR", "ANTHROPIC_API_KEY",
    ]) {
      await expect(store.setSecret({ name, value: TOKEN })).rejects.toMatchObject({ code: "reserved_name" });
    }
    expect(fs.existsSync(secretsPath())).toBe(false);
  });

  it("refuses a scope that is a path rather than a label", async () => {
    for (const scope of ["../etc", "a/b", "", "x".repeat(65)]) {
      await expect(store.setSecret({ name: "OK_NAME", value: TOKEN, scope })).rejects.toMatchObject({ code: "invalid_scope" });
    }
  });

  it("refuses an empty value, an over-long one, and one with control characters", async () => {
    await expect(store.setSecret({ name: "OK_NAME", value: "   " })).rejects.toMatchObject({ code: "invalid_value" });
    // Below the floor the redaction shares with it — a value the box would
    // inject and could not scrub is refused at the save.
    await expect(store.setSecret({ name: "OK_NAME", value: "short" }))
      .rejects.toMatchObject({ code: "value_too_short" });
    await expect(store.setSecret({ name: "OK_NAME", value: "x".repeat(store.MAX_SECRET_VALUE_CHARS + 1) }))
      .rejects.toMatchObject({ code: "value_too_long" });
    // A NUL would truncate the variable where the kernel copies it.
    await expect(store.setSecret({ name: "OK_NAME", value: "abcdefgh\u0000ijkl" })).rejects.toMatchObject({ code: "invalid_value" });
  });

  it("keeps the newlines a PEM key is made of, and trims the one a paste adds", async () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBg\n-----END PRIVATE KEY-----";
    await store.setSecret({ name: "DEPLOY_KEY", value: `${pem}\n`, scope: store.BOX_SCOPE, inject: true });
    switchOn(true);
    expect((await store.resolveSecretsForRun({ project: null })).env.DEPLOY_KEY).toBe(pem);
  });

  it("refuses a new entry at the cap rather than evicting one", async () => {
    for (let i = 0; i < store.MAX_SECRETS; i += 1) {
      await store.setSecret({ name: `TOKEN_${i}`, value: `value-number-${i}-long-enough` });
    }
    await expect(store.setSecret({ name: "ONE_MORE", value: TOKEN })).rejects.toMatchObject({ code: "full" });
    // Replacing one that is there still works at the cap.
    await expect(store.setSecret({ name: "TOKEN_0", value: "a-rotated-value-long-enough" })).resolves.toMatchObject({ name: "TOKEN_0" });
    expect(rows()).toHaveLength(store.MAX_SECRETS);
  });

  it("keeps createdAt and the owner's tick when a rotated value replaces one", async () => {
    const first = await store.setSecret({ name: "ROTATED", value: TOKEN, scope: store.BOX_SCOPE, inject: true });
    const again = await store.setSecret({ name: "ROTATED", value: "the-rotated-value-long-enough", scope: store.BOX_SCOPE });
    expect(again.createdAt).toBe(first.createdAt);
    // Re-pasting a rotated token is not a reason to re-ask whether runs may
    // have it.
    expect(again.inject).toBe(true);
    expect(rows()).toHaveLength(1);
  });

  it("holds one name per scope, and the same name in two scopes apart", async () => {
    await store.setSecret({ name: "API_KEY", value: "box-level-value-long-enough", scope: store.BOX_SCOPE });
    await store.setSecret({ name: "API_KEY", value: "shop-level-value-long-enough", scope: "shop" });
    await store.setSecret({ name: "API_KEY", value: "box-level-value-replaced-ok", scope: store.BOX_SCOPE });
    expect(rows()).toHaveLength(2);
  });
});

describe("the tick and the removal", () => {
  it("ticks and un-ticks one entry without touching its value", async () => {
    await store.setSecret({ name: "TICKABLE", value: TOKEN, scope: store.BOX_SCOPE, inject: false });
    expect((await store.setSecretInject({ name: "TICKABLE", scope: store.BOX_SCOPE, inject: true })).inject).toBe(true);
    switchOn(true);
    expect((await store.resolveSecretsForRun({ project: null })).env.TICKABLE).toBe(TOKEN);
    expect((await store.setSecretInject({ name: "TICKABLE", scope: store.BOX_SCOPE, inject: false })).inject).toBe(false);
    expect((await store.resolveSecretsForRun({ project: null })).env).toEqual({});
  });

  it("says so rather than inventing a row when the name is not there", async () => {
    await expect(store.setSecretInject({ name: "MISSING", inject: true })).rejects.toMatchObject({ code: "not_found" });
    await expect(store.deleteSecret({ name: "MISSING" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("removes one entry and leaves the other scope's alone", async () => {
    await store.setSecret({ name: "API_KEY", value: "box-level-value-long-enough", scope: store.BOX_SCOPE });
    await store.setSecret({ name: "API_KEY", value: "shop-level-value-long-enough", scope: "shop" });
    const left = await store.deleteSecret({ name: "API_KEY", scope: "shop" });
    expect(left).toMatchObject([{ name: "API_KEY", scope: store.BOX_SCOPE }]);
    expect(rows()).toHaveLength(1);
  });

  it("loses no entry when two writes overlap", async () => {
    // The reason the module serialises every mutation: two read-modify-writes
    // over one file, from two clicks in two windows. Overlapped without the
    // chain, the second writes the list it read before the first landed.
    await Promise.all([
      store.setSecret({ name: "FIRST_ONE", value: "first-value-long-enough" }),
      store.setSecret({ name: "SECOND_ONE", value: "second-value-long-enough" }),
      store.setSecret({ name: "THIRD_ONE", value: "third-value-long-enough" }),
    ]);
    expect((await store.listSecrets()).map((s) => s.name).sort()).toEqual(["FIRST_ONE", "SECOND_ONE", "THIRD_ONE"]);
  });

  it("does not let one failed write poison the next", async () => {
    const results = await Promise.allSettled([
      store.setSecret({ name: "bad name", value: TOKEN }),
      store.setSecret({ name: "GOOD_NAME", value: TOKEN }),
    ]);
    expect(results[0].status).toBe("rejected");
    expect(results[1].status).toBe("fulfilled");
  });
});

describe("the switch", () => {
  it("writes the config key, and refuses anything that is not a boolean", async () => {
    await expect(store.setInjectSecrets(true)).resolves.toBe(true);
    expect(configSet).toHaveBeenCalledWith(store.SECRET_INJECT_CONFIG_KEY, true);
    await expect(store.setInjectSecrets("yes")).rejects.toMatchObject({ code: "invalid_value" });
  });

  it("reads absent as off", async () => {
    configGet.mockResolvedValue(undefined);
    expect(await store.getInjectSecrets()).toBe(false);
    configGet.mockResolvedValue("true");
    // A string is not a yes: only the boolean the switch writes is.
    expect(await store.getInjectSecrets()).toBe(false);
  });
});

describe("a copy from the assistant (importSecret)", () => {
  it("files a NEW entry, never ticked, whatever the caller asked", async () => {
    const view = await store.importSecret({ name: "GITHUB_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, source: "hermes" });
    expect(view).toMatchObject({ name: "GITHUB_TOKEN", scope: store.BOX_SCOPE, inject: false, readable: true });
    expect(fileText()).not.toContain(TOKEN);
    // Un-ticked means no run gets it, even with the owner's switch on.
    switchOn(true);
    expect((await store.resolveSecretsForRun({ project: null })).names).toEqual([]);
  });

  it("refuses to replace an entry already there, and leaves it exactly as it was", async () => {
    await store.setSecret({ name: "GITHUB_TOKEN", value: "the-owners-own-value-0000", scope: store.BOX_SCOPE, inject: true });
    const before = rows();
    await expect(store.importSecret({ name: "GITHUB_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, source: "hermes" }))
      .rejects.toMatchObject({ code: "exists" });
    expect(rows()).toEqual(before);
    // The same name in another scope is a different entry, and is fine.
    await expect(store.importSecret({ name: "GITHUB_TOKEN", value: TOKEN, scope: "shop", source: "hermes" }))
      .resolves.toMatchObject({ scope: "shop", inject: false });
  });

  it("writes a row of the ordinary shape, so an older build reads it unchanged", async () => {
    await store.importSecret({ name: "GITHUB_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, source: "hermes" });
    expect(Object.keys(rows()[0]).sort()).toEqual(["createdAt", "inject", "iv", "keyId", "name", "scope", "tag", "updatedAt", "value"]);
  });

  it("applies the store's own rules to the copied value", async () => {
    await expect(store.importSecret({ name: "SHORT_TOKEN", value: "abc", scope: store.BOX_SCOPE, source: "hermes" }))
      .rejects.toMatchObject({ code: "value_too_short" });
    await expect(store.importSecret({ name: "LD_PRELOAD", value: TOKEN, scope: store.BOX_SCOPE, source: "hermes" }))
      .rejects.toMatchObject({ code: "reserved_name" });
    expect(fs.existsSync(secretsPath())).toBe(false);
  });
});

describe("a copy that expires", () => {
  const DAY = 24 * 60 * 60 * 1000;

  afterEach(() => {
    vi.useRealTimers();
  });

  /** An imported, ticked entry with the given expiry, and the owner's switch on. */
  async function importTicked(expiresAt: unknown, scope = store.BOX_SCOPE): Promise<void> {
    const view = await store.importSecret({ name: "IMPORT_ME_TOKEN", value: TOKEN, scope, source: "hermes", expiresAt });
    expect(view.inject).toBe(false);
    await store.setSecretInject({ name: "IMPORT_ME_TOKEN", scope, inject: true });
    switchOn(true);
  }

  it("lands un-ticked, with no expiry unless one was asked for", async () => {
    expect(await store.importSecret({ name: "IMPORT_ME_TOKEN", value: TOKEN, scope: "@box", source: "hermes" }))
      .toMatchObject({ name: "IMPORT_ME_TOKEN", scope: "@box", inject: false });
    expect((await store.listSecrets())[0]).not.toHaveProperty("expiresAt");
  });

  it("reaches a run until its date, and never after it", async () => {
    const until = new Date(Date.now() + DAY).toISOString();
    await importTicked(until);
    expect((await store.listSecrets())[0]).toMatchObject({ expiresAt: until, expired: false });
    expect((await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" })).names).toEqual(["IMPORT_ME_TOKEN"]);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * DAY);
    expect((await store.resolveSecretsForRun({ project: null, runId: "run-0000bbbb" })).names).toEqual([]);
    // Still listed, so the owner sees why runs stopped getting it.
    expect((await store.listSecrets())[0]).toMatchObject({ name: "IMPORT_ME_TOKEN", expired: true });
  });

  it("treats a stored date in the past, or an expiry it cannot read, as expired", async () => {
    await importTicked(new Date(Date.now() + DAY).toISOString());
    const [row] = rows();
    fs.writeFileSync(secretsPath(), JSON.stringify([
      { ...row, expiresAt: "2001-01-01T00:00:00.000Z" },
    ]));
    expect((await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" })).names).toEqual([]);
    fs.writeFileSync(secretsPath(), JSON.stringify([{ ...row, expiresAt: "next tuesday" }]));
    expect((await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" })).names).toEqual([]);
    // …while a row with no expiry at all, as every older build writes, still works.
    const plain = { ...row };
    delete plain.expiresAt;
    fs.writeFileSync(secretsPath(), JSON.stringify([plain]));
    expect((await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" })).names).toEqual(["IMPORT_ME_TOKEN"]);
  });

  it("goes to ONE run, and is gone once that run has ended", async () => {
    await importTicked("run", "shop");
    const first = await store.resolveSecretsForRun({ project: "shop", runId: "run-0000aaaa" });
    expect(first.names).toEqual(["IMPORT_ME_TOKEN"]);
    // The same run, resumed, still has it; any other run does not.
    expect((await store.resolveSecretsForRun({ project: "shop", runId: "run-0000aaaa" })).names).toEqual(["IMPORT_ME_TOKEN"]);
    expect((await store.resolveSecretsForRun({ project: "shop", runId: "run-0000bbbb" })).names).toEqual([]);
    // A resolve that names no run cannot claim it.
    expect((await store.resolveSecretsForRun({ project: "shop" })).names).toEqual([]);

    expect(await store.releaseRunSecrets((runId) => runId === "run-0000aaaa")).toEqual(["IMPORT_ME_TOKEN"]);
    expect(await store.listSecrets()).toEqual([]);
    expect((await store.resolveSecretsForRun({ project: "shop", runId: "run-0000aaaa" })).names).toEqual([]);
  });

  it("leaves a one-run copy nobody has been handed, and one whose run is still going", async () => {
    await importTicked("run");
    expect(await store.releaseRunSecrets(() => true)).toEqual([]);
    await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" });
    expect(await store.releaseRunSecrets((runId) => runId === "run-0000bbbb")).toEqual([]);
    expect((await store.listSecrets()).map((s) => s.name)).toEqual(["IMPORT_ME_TOKEN"]);
  });

  it("hands nothing when the owner's switch went off between the first look and the hand-out", async () => {
    await importTicked(new Date(Date.now() + DAY).toISOString());
    // ON for the look before the store's chain, OFF by the time the chain runs.
    let asked = 0;
    configGet.mockImplementation(async (key: string) => (key === store.SECRET_INJECT_CONFIG_KEY ? ++asked === 1 : undefined));
    expect((await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" })).names).toEqual([]);
  });

  it("drops a dated copy from values carried on to a later spawn once its day has gone by", async () => {
    await importTicked(new Date(Date.now() + DAY).toISOString());
    await store.setSecret({ name: "DEPLOY_TOKEN", value: "deploy-value-00000000", scope: store.BOX_SCOPE, inject: true });
    const resolved = await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" });
    expect(Object.keys(resolved.env).sort()).toEqual(["DEPLOY_TOKEN", "IMPORT_ME_TOKEN"]);
    expect(await store.withoutExpiredSecrets(resolved.env, resolved.scopes)).toEqual(resolved.env);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * DAY);
    expect(await store.withoutExpiredSecrets(resolved.env, resolved.scopes)).toEqual({ DEPLOY_TOKEN: "deploy-value-00000000" });
  });

  it("records when a dated copy stops being handed, so the retry that cannot read the store drops it past its day", async () => {
    const until = Date.now() + DAY;
    await importTicked(new Date(until).toISOString());
    await store.setSecret({ name: "DEPLOY_TOKEN", value: "deploy-value-00000000", scope: store.BOX_SCOPE, inject: true });
    const resolved = await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" });
    expect(resolved.expiresAt).toEqual({ IMPORT_ME_TOKEN: until });
    expect(store.withoutPastDueSecrets(resolved.env, resolved.expiresAt, until - 1)).toEqual(resolved.env);
    expect(store.withoutPastDueSecrets(resolved.env, resolved.expiresAt, until)).toEqual({ DEPLOY_TOKEN: "deploy-value-00000000" });
  });

  it("records no expiry for a one-run copy: its end is its run's, not a date", async () => {
    await importTicked("run");
    const resolved = await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" });
    expect(resolved.names).toEqual(["IMPORT_ME_TOKEN"]);
    expect(resolved.expiresAt).toEqual({});
  });

  it.skipIf(process.getuid?.() === 0)("names a one-run copy it could not claim, and hands it to nobody", async () => {
    await importTicked("run");
    // A store this box can read but not write: the claim cannot be recorded.
    fs.chmodSync(dataDir, 0o500);
    try {
      const resolved = await store.resolveSecretsForRun({ project: null, runId: "run-0000aaaa" });
      expect(resolved.names).toEqual([]);
      expect(resolved.unreadable).toEqual(["IMPORT_ME_TOKEN"]);
    } finally {
      fs.chmodSync(dataDir, 0o700);
    }
    // Still unclaimed, so a later run with a writable store gets it.
    expect((await store.resolveSecretsForRun({ project: null, runId: "run-0000bbbb" })).names).toEqual(["IMPORT_ME_TOKEN"]);
  });

  it("refuses an expiry that is already over, or is not one", async () => {
    for (const expiresAt of ["2001-01-01T00:00:00.000Z", "soon", 42, "2026-13-45"]) {
      await expect(store.importSecret({ name: "IMPORT_ME_TOKEN", value: TOKEN, scope: "@box", source: "hermes", expiresAt }))
        .rejects.toMatchObject({ code: "invalid_expiry" });
    }
    expect(fs.existsSync(secretsPath())).toBe(false);
  });
});

describe("the audit trail", () => {
  function audit(): Record<string, unknown>[] {
    const file = path.join(dataDir, "secrets-audit.log");
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }

  it("records every change by name and scope, and never a value", async () => {
    await store.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: store.BOX_SCOPE });
    await store.importSecret({ name: "GITHUB_TOKEN", value: "imported-value-0000", scope: "shop", source: "hermes" });
    await store.setSecretInject({ name: "GITHUB_TOKEN", scope: "shop", inject: true });
    await store.setSecretInject({ name: "GITHUB_TOKEN", scope: "shop", inject: false });
    await store.deleteSecret({ name: "DEPLOY_TOKEN", scope: store.BOX_SCOPE });
    await store.deleteSecretsForScope("shop");

    expect(audit().map(({ at, ...rest }) => (typeof at === "string" ? rest : { at, ...rest }))).toEqual([
      { action: "save", name: "DEPLOY_TOKEN", scope: store.BOX_SCOPE },
      { action: "import", name: "GITHUB_TOKEN", scope: "shop", source: "hermes" },
      { action: "tick", name: "GITHUB_TOKEN", scope: "shop" },
      { action: "untick", name: "GITHUB_TOKEN", scope: "shop" },
      { action: "delete", name: "DEPLOY_TOKEN", scope: store.BOX_SCOPE },
      { action: "delete", names: ["GITHUB_TOKEN"], scope: "shop", reason: "project_deleted" },
    ]);
    const text = fs.readFileSync(path.join(dataDir, "secrets-audit.log"), "utf-8");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("imported-value-0000");
    expect((fs.statSync(path.join(dataDir, "secrets-audit.log")).mode & 0o777).toString(8)).toBe("600");
  });

  it("records what a run was handed only once it was handed, by name and run id", async () => {
    await store.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, inject: true });
    await store.setSecret({ name: "SHOP_TOKEN", value: "shop-token-value-0000", scope: "shop", inject: true });
    switchOn(true);
    const resolved = await store.resolveSecretsForRun({ project: "shop", runId: "run-0000abcd" });
    // Resolving is not handing: the child may still fail to start.
    expect(audit().filter((line) => line.action === "inject")).toEqual([]);
    await store.recordRunSecretsHanded({ runId: "run-0000abcd", names: resolved.names, scopes: resolved.scopes, handed: true });

    // One line per scope the values came from: the box-wide key handed to the
    // shop's run is still filed under the box, not under the shop.
    const injects = audit().filter((line) => line.action === "inject");
    expect(injects).toHaveLength(2);
    expect(injects).toEqual(expect.arrayContaining([
      expect.objectContaining({ names: ["DEPLOY_TOKEN"], scope: store.BOX_SCOPE, runId: "run-0000abcd" }),
      expect.objectContaining({ names: ["SHOP_TOKEN"], scope: "shop", runId: "run-0000abcd" }),
    ]));
    // And nothing at all for a run that was handed none.
    await store.recordRunSecretsHanded({ runId: "run-0000beef", names: [], scopes: {}, handed: true });
    expect(audit().filter((line) => line.runId === "run-0000beef")).toEqual([]);
  });

  it("records a child that never started as NOT handed", async () => {
    await store.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, inject: true });
    switchOn(true);
    const resolved = await store.resolveSecretsForRun({ project: null, runId: "run-0000dead" });
    await store.recordRunSecretsHanded({ runId: "run-0000dead", names: resolved.names, scopes: resolved.scopes, handed: false });
    expect(audit().filter((line) => line.runId === "run-0000dead")).toEqual([
      expect.objectContaining({ action: "not_handed", names: ["DEPLOY_TOKEN"], scope: store.BOX_SCOPE, reason: "spawn_failed" }),
    ]);
  });

  it("files a project's override of a box-wide name under the project it came from", async () => {
    await store.setSecret({ name: "DEPLOY_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, inject: true });
    await store.setSecret({ name: "DEPLOY_TOKEN", value: "shop-deploy-value-0000", scope: "shop", inject: true });
    switchOn(true);
    const resolved = await store.resolveSecretsForRun({ project: "shop", runId: "run-0000cafe" });
    await store.recordRunSecretsHanded({ runId: "run-0000cafe", names: resolved.names, scopes: resolved.scopes, handed: true });

    const injects = audit().filter((line) => line.action === "inject");
    expect(injects).toEqual([expect.objectContaining({ names: ["DEPLOY_TOKEN"], scope: "shop", runId: "run-0000cafe" })]);
  });

  it("records the owner's switch when it actually changes, and the expiry of a copy", async () => {
    await store.setInjectSecrets(true);
    configGet.mockImplementation(async (key: string) => (key === store.SECRET_INJECT_CONFIG_KEY ? true : undefined));
    await store.setInjectSecrets(true);
    await store.setInjectSecrets(false);
    await store.importSecret({ name: "IMPORT_ME_TOKEN", value: TOKEN, scope: "@box", source: "hermes", expiresAt: "run" });
    expect(audit().map(({ at, ...rest }) => (typeof at === "string" ? rest : { at, ...rest }))).toEqual([
      { action: "switch_on" },
      { action: "switch_off" },
      { action: "import", name: "IMPORT_ME_TOKEN", scope: "@box", source: "hermes", expiresAt: "run" },
    ]);
  });

  it("records nothing for a switch the config store would not save", async () => {
    configSet.mockRejectedValueOnce(new Error("disk full"));
    await expect(store.setInjectSecrets(true)).rejects.toThrow();
    expect(audit()).toEqual([]);
  });

  it("records a one-run copy's removal when its run ends", async () => {
    await store.importSecret({ name: "IMPORT_ME_TOKEN", value: TOKEN, scope: "shop", source: "hermes", expiresAt: "run" });
    await store.setSecretInject({ name: "IMPORT_ME_TOKEN", scope: "shop", inject: true });
    switchOn(true);
    await store.resolveSecretsForRun({ project: "shop", runId: "run-0000f00d" });
    await store.releaseRunSecrets((runId) => runId === "run-0000f00d");
    expect(audit().at(-1)).toMatchObject({ action: "delete", names: ["IMPORT_ME_TOKEN"], scope: "shop", runId: "run-0000f00d", reason: "run_ended" });
    expect(fs.readFileSync(path.join(dataDir, "secrets-audit.log"), "utf-8")).not.toContain(TOKEN);
  });

  it("gives a claimed one-run copy back by scope AND name, leaving the paused run's copy of the same name alone", async () => {
    // The run was handed a box-wide one-run copy first…
    await store.importSecret({ name: "ONE_RUN_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, source: "hermes", expiresAt: "run" });
    await store.setSecretInject({ name: "ONE_RUN_TOKEN", scope: store.BOX_SCOPE, inject: true });
    switchOn(true);
    const held = await store.resolveSecretsForRun({ project: "shop", runId: "run-0000aa11" });
    expect(held.claimed).toEqual([{ name: "ONE_RUN_TOKEN", scope: store.BOX_SCOPE }]);
    // …and then the project's own copy of the SAME name arrives between the
    // pause and the resume. The next resolve gets the project's value and claims
    // that copy; the box-wide one stays the paused run's own.
    await store.importSecret({ name: "ONE_RUN_TOKEN", value: "shop-one-run-value-000", scope: "shop", source: "hermes", expiresAt: "run" });
    await store.setSecretInject({ name: "ONE_RUN_TOKEN", scope: "shop", inject: true });
    const resolved = await store.resolveSecretsForRun({ project: "shop", runId: "run-0000aa11" });
    expect(resolved.env.ONE_RUN_TOKEN).toBe("shop-one-run-value-000");
    expect(resolved.claimed).toEqual([{ name: "ONE_RUN_TOKEN", scope: "shop" }]);

    // A refused resume gives back exactly what this resolve claimed. Matched by
    // name alone it would take the box-wide copy too, and the paused run would
    // come back to a credential it no longer holds (TASK-2501 PR-E,
    // CodeRabbit's finding on #1511).
    expect(await store.releaseRunSecretNames("run-0000aa11", resolved.claimed)).toEqual(["ONE_RUN_TOKEN"]);
    expect(rows().filter((row) => row.name === "ONE_RUN_TOKEN").map((row) => row.scope)).toEqual([store.BOX_SCOPE]);
  });

  it("records nothing for a change the store refused", async () => {
    await expect(store.setSecret({ name: "PATH", value: TOKEN })).rejects.toMatchObject({ code: "reserved_name" });
    await expect(store.deleteSecret({ name: "MISSING_TOKEN" })).rejects.toMatchObject({ code: "not_found" });
    expect(audit()).toEqual([]);
  });
});

describe("a run's values read back after a web server restart (TASK-3663)", () => {
  const later = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

  beforeEach(async () => {
    switchOn(true);
    await store.setSecret({ name: "BOX_WIDE", value: "box-scope-value-long-enough", scope: store.BOX_SCOPE, inject: true });
    await store.setSecret({ name: "STRIPE_KEY", value: "box-level-stripe-key-value", scope: store.BOX_SCOPE, inject: true });
    await store.setSecret({ name: "STRIPE_KEY", value: "shop-level-stripe-key-value", scope: "shop", inject: true });
  });

  it("gives back exactly what the run's resolve handed it, from the scopes on its record, claiming and writing nothing — the switch off or not", async () => {
    const resolved = await store.resolveSecretsForRun({ project: "shop", runId: "run-a" });
    const since = Date.now();
    await later();
    switchOn(false);
    const before = fileText();
    const back = await store.readRunSecretsBack({ project: "shop", scopes: resolved.scopes, runId: "run-a", names: resolved.names, since });
    expect(back).toEqual({ env: resolved.env, scopes: resolved.scopes, expiresAt: {}, missing: [] });
    expect(back.env.STRIPE_KEY).toBe("shop-level-stripe-key-value");
    expect(fileText()).toBe(before);
  });

  it("never reads back a one-run copy the run holds, though its row is still in the store under that run", async () => {
    await store.importSecret({ name: "ONE_RUN_TOKEN", value: TOKEN, scope: store.BOX_SCOPE, source: "hermes", expiresAt: "run" });
    await store.setSecretInject({ name: "ONE_RUN_TOKEN", scope: store.BOX_SCOPE, inject: true });
    const since = Date.now();
    await later();
    const resolved = await store.resolveSecretsForRun({ project: "shop", runId: "run-a" });
    expect(resolved.env.ONE_RUN_TOKEN).toBe(TOKEN);
    expect(rows().find((r) => r.name === "ONE_RUN_TOKEN")?.usedBy).toBe("run-a");
    const back = await store.readRunSecretsBack({ project: "shop", scopes: resolved.scopes, runId: "run-a", names: resolved.names, since });
    expect(back.missing).toEqual(["ONE_RUN_TOKEN"]);
    expect(back.env).not.toHaveProperty("ONE_RUN_TOKEN");
    expect(Object.values(back.env)).not.toContain(TOKEN);
  });

  it("does not read the box's value back for a project entry removed since: the name is missing", async () => {
    const resolved = await store.resolveSecretsForRun({ project: "shop", runId: "run-a" });
    const since = Date.now();
    await later();
    await store.deleteSecret({ name: "STRIPE_KEY", scope: "shop" });
    const back = await store.readRunSecretsBack({ project: "shop", scopes: resolved.scopes, runId: "run-a", names: resolved.names, since });
    expect(back.missing).toEqual(["STRIPE_KEY"]);
    expect(back.env).toEqual({ BOX_WIDE: "box-scope-value-long-enough" });
  });

  it("reads nothing back for a record with no scopes on it (from before they were kept): the project a run is in now may not be the one it started in, so a box entry from before the run never stands in", async () => {
    const resolved = await store.resolveSecretsForRun({ project: "shop", runId: "run-a" });
    expect(resolved.env.STRIPE_KEY).toBe("shop-level-stripe-key-value");
    const since = Date.now();
    await later();
    // The owner's project folder moved since: the run's folder is in no project now.
    const moved = await store.readRunSecretsBack({ project: null, runId: "run-a", names: resolved.names, since });
    expect(moved.missing.sort()).toEqual(["BOX_WIDE", "STRIPE_KEY"]);
    expect(moved.env).toEqual({});
    // Nor in the project it is still in, its own entry there or not.
    expect((await store.readRunSecretsBack({ project: "shop", runId: "run-a", names: resolved.names, since })).missing.sort()).toEqual(["BOX_WIDE", "STRIPE_KEY"]);
    await store.deleteSecret({ name: "STRIPE_KEY", scope: "shop" });
    const back = await store.readRunSecretsBack({ project: "shop", runId: "run-a", names: resolved.names, since });
    expect(back.missing.sort()).toEqual(["BOX_WIDE", "STRIPE_KEY"]);
    expect(back.env).toEqual({});
  });

  it("does not guess at a value saved again since the run started, nor at a name with no entry, nor when the store cannot be read", async () => {
    const resolved = await store.resolveSecretsForRun({ project: null, runId: "run-a" });
    const since = Date.now();
    await later();
    await store.setSecret({ name: "BOX_WIDE", value: "a-new-box-scope-value-long", scope: store.BOX_SCOPE, inject: true });
    const back = await store.readRunSecretsBack({ project: null, scopes: resolved.scopes, runId: "run-a", names: [...resolved.names, "GONE_KEY"], since });
    expect(back.missing.sort()).toEqual(["BOX_WIDE", "GONE_KEY"]);
    expect(back.env).toEqual({ STRIPE_KEY: "box-level-stripe-key-value" });
    fs.writeFileSync(secretsPath(), "not json");
    expect((await store.readRunSecretsBack({ project: null, runId: "run-a", names: ["STRIPE_KEY"], since })).missing).toEqual(["STRIPE_KEY"]);
  });
});
