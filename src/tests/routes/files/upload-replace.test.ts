import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * TASK-2446 — an upload that replaces a file never writes over it in place:
 * it goes to a temporary file beside it (src/lib/upload-temp.ts) and is
 * renamed over the destination only once the whole body was accepted. So an
 * overwrite refused part-way (the upload limit or the quota, on a body that
 * did not declare its size), failed by an error or abandoned by the client
 * leaves the old file exactly as it was, and no temporary file behind; a
 * successful one replaces it whole, with its permission bits, and the
 * temporary file never shows in a listing or a search. Both upload kinds,
 * for a member of staff and for the owner.
 */

const ROOT = path.join(fs.realpathSync(os.tmpdir()), `clawbox-files-replace-${process.pid}-${Date.now()}`);
const OWNER = path.join(ROOT, "owner");
const IVAN = path.join(ROOT, "home", "ivan");
const DATA = path.join(ROOT, "clawbox-data", "data");
const KB = 1024;
const MB = 1024 * 1024;
const OLD = "the old contents, which must survive";
const TEMP_RE = /^\.clawbox-upload-[0-9a-f]{16}\.part$/;

const who = vi.hoisted(() => ({ current: null as null | { username: string; isOwner: boolean } }));

vi.mock("@/lib/owner-session", () => ({
  personSession: vi.fn(async () => who.current),
  hasPersonSession: vi.fn(async () => who.current !== null),
  hasOwnerSession: vi.fn(async () => who.current?.isOwner === true),
}));
vi.mock("@/lib/org-mode-server", () => ({
  readOrgModeStrict: vi.fn(async () => true),
  readOrgMode: vi.fn(async () => true),
}));
vi.mock("@/lib/clawbox-users", () => ({
  userHomeDir: vi.fn(async (name: string) => (name === "ivan" ? IVAN : null)),
  grantHomeAccess: vi.fn(async () => "ok" as const),
}));

// A window between the move handler's first look at its sources and the
// guarded move (src/lib/user-upload-guard.ts `guardedMove`), which must ask
// every source again right before it moves anything.
const moveWindow = vi.hoisted(() => ({ during: null as null | (() => Promise<void>) }));
vi.mock("@/lib/user-upload-guard", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/user-upload-guard")>();
  return {
    ...real,
    guardedMove: async <T,>(opts: Parameters<typeof real.guardedMove>[0], move: () => T) => {
      if (moveWindow.during) await moveWindow.during();
      return real.guardedMove(opts, move);
    },
  };
});

type Handler = (req: NextRequest, ctx?: unknown) => Promise<Response>;
let list: Handler;
let post: Handler;
let put: Handler;
let download: (req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) => Promise<Response>;
let rename: (req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) => Promise<Response>;
let resetCaches: () => void;
let resetUsage: () => void;

const url = (p: string) => new URL(`http://localhost${p}`);

/** A body that sends `bytes`, then either ends, errors (the client went away) or waits for `release`. */
function body(bytes: number, { fail = false, hold }: { fail?: boolean; hold?: Promise<void> } = {}) {
  const chunk = new Uint8Array(64 * KB).fill(0x6e);
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let sent = 0; sent < bytes; sent += chunk.length) {
        controller.enqueue(chunk.subarray(0, Math.min(chunk.length, bytes - sent)));
        if (hold && sent + chunk.length >= bytes / 2 && sent < bytes / 2) await hold;
      }
      if (fail) controller.error(new Error("the client went away"));
      else controller.close();
    },
  });
}

function putStream(dir: string, name: string, stream: ReadableStream<Uint8Array>, query = "") {
  return put(new NextRequest(url(`/setup-api/files?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}${query}`), {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: stream,
    duplex: "half",
  } as RequestInit as ConstructorParameters<typeof NextRequest>[1]));
}

/** A multipart upload sent as a stream, so it declares no length. */
function multipartStream(dir: string, name: string, bytes: number, { fail = false, query = "" } = {}) {
  const boundary = "----b" + Date.now();
  const head = new TextEncoder().encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
  const chunk = new Uint8Array(64 * KB).fill(0x6d);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(head);
      for (let sent = 0; sent < bytes; sent += chunk.length) controller.enqueue(chunk.subarray(0, Math.min(chunk.length, bytes - sent)));
      // Gone only once the part is being written: the file is open by then.
      if (fail) {
        await new Promise((r) => setTimeout(r, 100));
        controller.error(new Error("the client went away"));
      } else {
        controller.enqueue(tail);
        controller.close();
      }
    },
  });
  return post(new NextRequest(url(`/setup-api/files?dir=${encodeURIComponent(dir)}${query}`), {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body: stream,
    duplex: "half",
  } as RequestInit as ConstructorParameters<typeof NextRequest>[1]));
}

function setLimits(limits: Record<string, number>) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, "config.json"), JSON.stringify({ user_limits: limits }));
}

const temps = (dir: string) => fs.readdirSync(dir).filter((n) => TEMP_RE.test(n));
const filesIn = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
const settle = () => new Promise((r) => setTimeout(r, 50));

beforeAll(async () => {
  process.env.FILES_ROOT = OWNER;
  process.env.CLAWBOX_ROOT = path.join(ROOT, "clawbox-data");
  vi.resetModules();
  ({ GET: list, POST: post, PUT: put } = await import("@/app/setup-api/files/route"));
  ({ GET: download, PUT: rename } = await import("@/app/setup-api/files/[...path]/route"));
  ({ resetFilesScopeCachesForTests: resetCaches } = await import("@/lib/files-scope-server"));
  ({ resetHomeUsageForTests: resetUsage } = await import("@/lib/home-usage"));
});

beforeEach(() => {
  who.current = { username: "ivan", isOwner: false };
  setLimits({ uploadMaxMb: 1, homeQuotaMb: 3 });
  for (const dir of [IVAN, OWNER, path.join(OWNER, "Shared")]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(IVAN, "doc.txt"), OLD);
  fs.writeFileSync(path.join(OWNER, "doc.txt"), OLD);
  resetCaches();
  resetUsage();
});

afterAll(() => {
  delete process.env.FILES_ROOT;
  delete process.env.CLAWBOX_ROOT;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("an overwrite refused part-way keeps the old file", () => {
  it("a raw upload over the limit that never declared its size", async () => {
    const res = await putStream("Home", "doc.txt", body(2 * MB));
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("upload_too_large");
    await settle();
    expect(fs.readFileSync(path.join(IVAN, "doc.txt"), "utf-8")).toBe(OLD);
    expect(temps(IVAN)).toEqual([]);
  });

  it("a raw upload past the quota that never declared its size", async () => {
    setLimits({ uploadMaxMb: 0, homeQuotaMb: 1 });
    const res = await putStream("Home", "doc.txt", body(Math.round(1.5 * MB)));
    expect(res.status).toBe(507);
    expect((await res.json()).code).toBe("quota_exceeded");
    await settle();
    expect(fs.readFileSync(path.join(IVAN, "doc.txt"), "utf-8")).toBe(OLD);
    expect(temps(IVAN)).toEqual([]);
  });

  it("a multipart upload over the limit that never declared its size", async () => {
    const res = await multipartStream("Home", "doc.txt", 2 * MB);
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("upload_too_large");
    await settle();
    expect(fs.readFileSync(path.join(IVAN, "doc.txt"), "utf-8")).toBe(OLD);
    expect(temps(IVAN)).toEqual([]);
  });
});

describe("an overwrite the client abandons keeps the old file", () => {
  it("a raw upload, for a member of staff and for the owner", async () => {
    for (const [as, dir, folder] of [[{ username: "ivan", isOwner: false }, "Home", IVAN], [{ username: "owner", isOwner: true }, "", OWNER]] as const) {
      who.current = as;
      const res = await putStream(dir, "doc.txt", body(300 * KB, { fail: true }));
      expect(res.status, as.username).toBeGreaterThanOrEqual(400);
      await settle();
      expect(fs.readFileSync(path.join(folder, "doc.txt"), "utf-8"), as.username).toBe(OLD);
      expect(temps(folder), as.username).toEqual([]);
    }
  });

  it("a multipart upload, for a member of staff and for the owner", async () => {
    for (const [as, dir, folder] of [[{ username: "ivan", isOwner: false }, "Home", IVAN], [{ username: "owner", isOwner: true }, "", OWNER]] as const) {
      who.current = as;
      const res = await multipartStream(dir, "doc.txt", 300 * KB, { fail: true });
      expect(res.status, as.username).toBeGreaterThanOrEqual(400);
      await settle();
      expect(fs.readFileSync(path.join(folder, "doc.txt"), "utf-8"), as.username).toBe(OLD);
      expect(temps(folder), as.username).toEqual([]);
    }
  });
});

describe("an overwrite that succeeds", () => {
  it("replaces the file whole only once the body has arrived, and leaves no temporary file", async () => {
    let release: () => void = () => {};
    const hold = new Promise<void>((r) => { release = r; });
    const pending = putStream("Home", "doc.txt", body(400 * KB, { hold }));
    // Half-way: the destination still holds the old file; the new bytes are in a
    // temporary file beside it, which no listing or search shows.
    await new Promise((r) => setTimeout(r, 100));
    expect(fs.readFileSync(path.join(IVAN, "doc.txt"), "utf-8")).toBe(OLD);
    expect(temps(IVAN)).toHaveLength(1);
    const shown = await (await list(new NextRequest(url("/setup-api/files?dir=Home")))).json();
    expect(shown.files.map((f: { name: string }) => f.name).some((n: string) => TEMP_RE.test(n))).toBe(false);
    const found = await (await list(new NextRequest(url("/setup-api/files?dir=Home&search=clawbox-upload&hidden=1")))).json();
    expect(found.files).toEqual([]);
    release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(fs.statSync(path.join(IVAN, "doc.txt")).size).toBe(400 * KB);
    expect(temps(IVAN)).toEqual([]);
  });

  it("keeps the replaced file's permission bits, for both upload kinds", async () => {
    who.current = { username: "owner", isOwner: true };
    fs.chmodSync(path.join(OWNER, "doc.txt"), 0o640);
    expect((await putStream("", "doc.txt", body(10 * KB))).status).toBe(200);
    expect(fs.statSync(path.join(OWNER, "doc.txt")).mode & 0o777).toBe(0o640);
    fs.chmodSync(path.join(OWNER, "doc.txt"), 0o600);
    expect((await multipartStream("", "doc.txt", 20 * KB)).status).toBe(200);
    expect(fs.statSync(path.join(OWNER, "doc.txt")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(OWNER, "doc.txt")).size).toBe(20 * KB);
    expect(temps(OWNER)).toEqual([]);
  });

  it("counts the replacement once against the quota, net of what it replaced", async () => {
    setLimits({ uploadMaxMb: 0, homeQuotaMb: 2 });
    fs.writeFileSync(path.join(IVAN, "doc.txt"), Buffer.alloc(Math.round(1.5 * MB)));
    // 1.5 MB replaced by 1.5 MB: fits, because the old file gives its room back.
    expect((await putStream("Home", "doc.txt", body(Math.round(1.5 * MB)))).status).toBe(200);
    // And the home now holds 1.5 MB, not 3: another 400 KB still fits.
    expect((await putStream("Home", "more.bin", body(400 * KB))).status).toBe(200);
    expect(temps(IVAN)).toEqual([]);
  });
});

// TASK-4061: an upload that says what to do about a taken name (`conflict`,
// the move's own word) never replaces a file.
describe("an upload that may not replace", () => {
  const KINDS = [
    ["a raw upload", (dir: string, name: string, query: string) => putStream(dir, name, body(10 * KB), query)],
    ["a multipart upload", (dir: string, name: string, query: string) => multipartStream(dir, name, 10 * KB, { query })],
  ] as const;
  const VIEWS = [
    [{ username: "ivan", isOwner: false }, "Home", IVAN],
    [{ username: "owner", isOwner: true }, "", OWNER],
  ] as const;

  for (const [kind, send] of KINDS) {
    it(`${kind} onto a taken name is refused, and so is a skip: nothing written, nothing left behind`, async () => {
      for (const [as, dir, folder] of VIEWS) {
        who.current = as;
        for (const answer of ["fail", "skip"]) {
          const res = await send(dir, "doc.txt", `&conflict=${answer}`);
          expect(res.status, as.username).toBe(409);
          expect((await res.json()).code, as.username).toBe("conflict");
          await settle();
          expect(filesIn(folder), as.username).toEqual(["doc.txt"]);
          expect(fs.readFileSync(path.join(folder, "doc.txt"), "utf-8"), as.username).toBe(OLD);
        }
      }
    });

    it(`${kind} that keeps both takes the next free number, as a move does`, async () => {
      for (const [as, dir, folder] of VIEWS) {
        who.current = as;
        for (const free of ["doc (2).txt", "doc (3).txt"]) {
          const res = await send(dir, "doc.txt", "&conflict=rename");
          expect(res.status, as.username).toBe(200);
          expect((await res.json()).name, as.username).toBe(free);
          expect(fs.statSync(path.join(folder, free)).size, as.username).toBe(10 * KB);
        }
        expect(fs.readFileSync(path.join(folder, "doc.txt"), "utf-8"), as.username).toBe(OLD);
        expect(temps(folder), as.username).toEqual([]);
      }
    });
  }

  it("numbers a name beside the file itself, also when the name carries its folder", async () => {
    who.current = { username: "ivan", isOwner: false };
    fs.mkdirSync(path.join(IVAN, "docs"), { recursive: true });
    fs.writeFileSync(path.join(IVAN, "docs", "doc.txt"), OLD);
    // The same number one folder up leads out of his view: no business of this upload.
    fs.symlinkSync(path.join(OWNER, "doc.txt"), path.join(IVAN, "doc (2).txt"));
    const res = await putStream("Home", "docs/doc.txt", body(KB), "&conflict=rename");
    expect(res.status).toBe(200);
    expect(fs.statSync(path.join(IVAN, "docs", "doc (2).txt")).size).toBe(KB);
    expect(fs.readFileSync(path.join(IVAN, "docs", "doc.txt"), "utf-8")).toBe(OLD);
  });

  it("does not replace a file that took the name while the upload was running", async () => {
    for (const [answer, status] of [["fail", 409], ["rename", 200]] as const) {
      fs.rmSync(path.join(IVAN, "late.txt"), { force: true });
      let release: () => void = () => {};
      const hold = new Promise<void>((r) => { release = r; });
      const pending = putStream("Home", "late.txt", body(400 * KB, { hold }), `&conflict=${answer}`);
      await new Promise((r) => setTimeout(r, 100));
      expect(temps(IVAN), answer).toHaveLength(1);
      fs.writeFileSync(path.join(IVAN, "late.txt"), OLD);
      release();
      expect((await pending).status, answer).toBe(status);
      expect(fs.readFileSync(path.join(IVAN, "late.txt"), "utf-8"), answer).toBe(OLD);
      expect(fs.existsSync(path.join(IVAN, "late (2).txt")), answer).toBe(answer === "rename");
      expect(temps(IVAN), answer).toEqual([]);
    }
  });

  it("holds on a disk without hard links too", async () => {
    const link = vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("no links here"), { code: "EPERM" }); });
    try {
      const res = await putStream("Home", "doc.txt", body(10 * KB), "&conflict=rename");
      expect((await res.json()).name).toBe("doc (2).txt");
      expect(link).toHaveBeenCalledTimes(2);
    } finally {
      link.mockRestore();
    }
    expect(fs.readFileSync(path.join(IVAN, "doc.txt"), "utf-8")).toBe(OLD);
    expect(fs.statSync(path.join(IVAN, "doc (2).txt")).size).toBe(10 * KB);
    expect(temps(IVAN)).toEqual([]);
  });

  it("replaces nothing there either when the name is taken at the last moment", async () => {
    // Just before the upload gets its name, a rival takes it.
    let rivalAt: string | null = null;
    const rival = (to: unknown) => {
      if (rivalAt === null || to !== rivalAt) return;
      fs.writeFileSync(rivalAt, OLD);
      rivalAt = null;
    };
    const { renameSync } = fs;
    const { copyFile } = fs.promises;
    const spies = [
      vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("no links here"), { code: "EPERM" }); }),
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { rival(to); renameSync(from, to); }),
      vi.spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => { rival(to); await copyFile(from, to, mode); }),
    ];
    try {
      const late = path.join(IVAN, "late.txt");
      rivalAt = late;
      const refused = await putStream("Home", "late.txt", body(10 * KB), "&conflict=fail");
      expect(refused.status).toBe(409);
      expect((await refused.json()).code).toBe("conflict");
      expect(fs.readFileSync(late, "utf-8")).toBe(OLD);
      rivalAt = path.join(IVAN, "late (2).txt");
      const kept = await putStream("Home", "late.txt", body(10 * KB), "&conflict=rename");
      expect((await kept.json()).name).toBe("late (3).txt");
      expect(fs.readFileSync(late, "utf-8")).toBe(OLD);
      expect(fs.readFileSync(path.join(IVAN, "late (2).txt"), "utf-8")).toBe(OLD);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(temps(IVAN)).toEqual([]);
  });

  it("counts whole against the quota: the file it stands beside gives no room back", async () => {
    setLimits({ uploadMaxMb: 0, homeQuotaMb: 2 });
    fs.writeFileSync(path.join(IVAN, "doc.txt"), Buffer.alloc(Math.round(1.5 * MB)));
    const res = await putStream("Home", "doc.txt", body(MB), "&conflict=rename");
    expect(res.status).toBe(507);
    expect((await res.json()).code).toBe("quota_exceeded");
    expect(filesIn(IVAN)).toEqual(["doc.txt"]);
  });
});

// TASK-4061: a save that names the version the file was opened with replaces that one only.
describe("a save of a file that was opened", () => {
  const VIEWS = [
    [{ username: "ivan", isOwner: false }, "Home", IVAN],
    [{ username: "owner", isOwner: true }, "", OWNER],
  ] as const;
  const open = async (dir: string) => {
    const at = [...(dir ? [dir] : []), "doc.txt"];
    const res = await download(new NextRequest(url(`/setup-api/files/${at.join("/")}`)), { params: Promise.resolve({ path: at }) });
    expect(await res.text()).toBe(OLD);
    return res.headers.get("X-File-Version")!;
  };
  const save = (dir: string, text: string, version: string) => putStream(dir, "doc.txt", new Blob([text]).stream(), `&version=${encodeURIComponent(version)}`);

  it("is refused once the file changed or is gone, with nothing written", async () => {
    for (const [as, dir, folder] of VIEWS) {
      who.current = as;
      const file = path.join(folder, "doc.txt");
      const version = await open(dir);
      // As long as before: only the time of the write tells them apart.
      const newer = OLD.toUpperCase();
      await settle();
      fs.writeFileSync(file, newer);
      const res = await save(dir, "mine", version);
      expect(res.status, as.username).toBe(409);
      expect((await res.json()).code, as.username).toBe("changed");
      expect(fs.readFileSync(file, "utf-8"), as.username).toBe(newer);
      fs.rmSync(file);
      expect((await save(dir, "mine", version)).status, as.username).toBe(409);
      // Its folder is gone with it: not made again either.
      const gone = await save(path.join(dir, "moved-away"), "mine", version);
      expect([gone.status, (await gone.json()).code], as.username).toEqual([409, "changed"]);
      expect(fs.existsSync(path.join(folder, "moved-away")), as.username).toBe(false);
      expect(filesIn(folder), as.username).toEqual([]);
    }
  });

  it("is refused when the newer text is as long and carries the same time", async () => {
    for (const [as, dir, folder] of VIEWS) {
      who.current = as;
      const file = path.join(folder, "doc.txt");
      const at = new Date("2026-09-01T10:00:00.000Z");
      fs.utimesSync(file, at, at);
      const version = await open(dir);
      fs.writeFileSync(file, OLD.toUpperCase());
      fs.utimesSync(file, at, at);
      expect((await save(dir, "mine", version)).status, as.username).toBe(409);
      expect(fs.readFileSync(file, "utf-8"), as.username).toBe(OLD.toUpperCase());
    }
  });

  it("goes by the version of the very text that was sent, whatever was written meanwhile", async () => {
    for (const [as, dir, folder] of VIEWS) {
      who.current = as;
      const at = [...(dir ? [dir] : []), "doc.txt"];
      const res = await download(new NextRequest(url(`/setup-api/files/${at.join("/")}`)), { params: Promise.resolve({ path: at }) });
      fs.writeFileSync(path.join(folder, "doc.txt"), OLD.toUpperCase());
      const sent = Buffer.from(await res.arrayBuffer());
      expect(res.headers.get("X-File-Version"), as.username).toBe(createHash("sha256").update(sent).digest("hex"));
    }
  });

  it("is refused over a file that grew too long for a version, without reading it", async () => {
    for (const [as, dir, folder] of VIEWS) {
      who.current = as;
      const file = path.join(folder, "doc.txt");
      const version = await open(dir);
      fs.truncateSync(file, 4 * MB + 1);
      const reads = vi.spyOn(fs, "readSync");
      const res = await save(dir, "mine", version);
      // One short read for the text that was sent, and its end.
      expect(reads.mock.calls.length, as.username).toBeLessThanOrEqual(2);
      reads.mockRestore();
      expect([res.status, (await res.json()).code], as.username).toEqual([409, "changed"]);
      expect(fs.statSync(file).size, as.username).toBe(4 * MB + 1);
    }
  });

  it("takes the same save again when its first answer was lost", async () => {
    for (const [as, dir, folder] of VIEWS) {
      who.current = as;
      const version = await open(dir);
      const first = await save(dir, "mine", version);
      const again = await save(dir, "mine", version);
      expect(again.status, as.username).toBe(200);
      expect((await again.json()).version, as.username).toBe((await first.json()).version);
      expect(fs.readFileSync(path.join(folder, "doc.txt"), "utf-8"), as.username).toBe("mine");
      // Another text by the old version is still refused.
      expect((await save(dir, "more", version)).status, as.username).toBe(409);
    }
  });

  it("answers the version it saved, which the next save goes by; `*` saves over anything", async () => {
    for (const [as, dir, folder] of VIEWS) {
      who.current = as;
      const file = path.join(folder, "doc.txt");
      const first = await save(dir, "one", await open(dir));
      expect(first.status, as.username).toBe(200);
      const second = await save(dir, "two", (await first.json()).version);
      expect(second.status, as.username).toBe(200);
      expect(fs.readFileSync(file, "utf-8"), as.username).toBe("two");
      fs.writeFileSync(file, "someone else's");
      const over = await save(dir, "three", "*");
      expect(over.status, as.username).toBe(200);
      expect((await save(dir, "four", (await over.json()).version)).status, as.username).toBe(200);
      expect(fs.readFileSync(file, "utf-8"), as.username).toBe("four");
    }
  });
});

describe("a write error", () => {
  it("leaves the old file and no temporary file when the rename cannot happen", async () => {
    who.current = { username: "owner", isOwner: true };
    // A folder of that name: the body is accepted, the rename over it fails.
    fs.mkdirSync(path.join(OWNER, "taken"));
    fs.writeFileSync(path.join(OWNER, "taken", "inside.txt"), OLD);
    const res = await putStream("", "taken", body(10 * KB));
    expect(res.status).toBe(500);
    expect(fs.readFileSync(path.join(OWNER, "taken", "inside.txt"), "utf-8")).toBe(OLD);
    expect(temps(OWNER)).toEqual([]);
  });
});

describe("two overwrites of one file at once", () => {
  it("leave the home's figure equal to what is on disk, whichever lands first", async () => {
    const { homeUsage, measureHomeUsage } = await import("@/lib/home-usage");
    setLimits({ uploadMaxMb: 0, homeQuotaMb: 10 });
    fs.writeFileSync(path.join(IVAN, "doc.txt"), Buffer.alloc(MB));
    expect((await homeUsage(IVAN))?.bytes).toBe(MB);
    let releaseA: () => void = () => {};
    let releaseB: () => void = () => {};
    const holdA = new Promise<void>((r) => { releaseA = r; });
    const holdB = new Promise<void>((r) => { releaseB = r; });
    // Both begin while doc.txt is 1 MB; A (256 KB) lands first, then B (1 MB)
    // replaces A's file, not the 1 MB one either of them saw at its start.
    const a = putStream("Home", "doc.txt", body(256 * KB, { hold: holdA }));
    await new Promise((r) => setTimeout(r, 100));
    const b = putStream("Home", "doc.txt", body(MB, { hold: holdB }));
    await new Promise((r) => setTimeout(r, 100));
    releaseA();
    expect((await a).status).toBe(200);
    releaseB();
    expect((await b).status).toBe(200);
    expect(fs.statSync(path.join(IVAN, "doc.txt")).size).toBe(MB);
    const cached = (await homeUsage(IVAN))?.bytes;
    const onDisk = (await measureHomeUsage(IVAN))?.bytes;
    expect(cached).toBe(onDisk);
  });
});

describe("a folder an upload is still writing into", () => {
  it("is neither moved nor renamed until the upload has finished, so its temporary file is never stranded", async () => {
    who.current = { username: "owner", isOwner: true };
    const pack = path.join(OWNER, "Shared", "pack");
    fs.mkdirSync(pack, { recursive: true });
    fs.mkdirSync(path.join(OWNER, "Shared", "archive"), { recursive: true });
    let release: () => void = () => {};
    const hold = new Promise<void>((r) => { release = r; });
    const pending = putStream("Shared/pack", "file.bin", body(400 * KB, { hold }));
    await new Promise((r) => setTimeout(r, 100));
    expect(temps(pack)).toHaveLength(1);
    const move = await post(new NextRequest(url("/setup-api/files?dir=Shared/archive"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "move", paths: ["Shared/pack"] }),
    }));
    expect(move.status).toBe(409);
    expect((await move.json()).code).toBe("upload_in_progress");
    const renamed = await rename(
      new NextRequest(url("/setup-api/files/Shared/pack"), { method: "PUT", body: JSON.stringify({ newName: "pack2" }) }),
      { params: Promise.resolve({ path: ["Shared", "pack"] }) },
    );
    expect(renamed.status).toBe(409);
    expect((await renamed.json()).code).toBe("upload_in_progress");
    release();
    expect((await pending).status).toBe(200);
    expect(fs.statSync(path.join(pack, "file.bin")).size).toBe(400 * KB);
    expect(temps(pack)).toEqual([]);
    // Once it has finished, the folder moves as any other.
    const after = await post(new NextRequest(url("/setup-api/files?dir=Shared/archive"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "move", paths: ["Shared/pack"] }),
    }));
    expect(after.status).toBe(200);
    expect(fs.existsSync(path.join(OWNER, "Shared", "archive", "pack", "file.bin"))).toBe(true);
  });

  it("is not moved when the upload begins after the move first looked, with the quota off", async () => {
    setLimits({ uploadMaxMb: 0, homeQuotaMb: 0 });
    const pack = path.join(OWNER, "Shared", "pack");
    for (const [as, to] of [[{ username: "owner", isOwner: true }, "Shared/archive"], [{ username: "ivan", isOwner: false }, "Home"]] as const) {
      who.current = as;
      fs.rmSync(pack, { recursive: true, force: true });
      fs.mkdirSync(pack, { recursive: true });
      fs.mkdirSync(path.join(OWNER, "Shared", "archive"), { recursive: true });
      let release: () => void = () => {};
      const hold = new Promise<void>((r) => { release = r; });
      const upload: { pending?: Promise<Response> } = {};
      // The check finds nothing being written; the upload begins right after.
      moveWindow.during = async () => {
        moveWindow.during = null;
        upload.pending = putStream("Shared/pack", "file.bin", body(400 * KB, { hold }));
        for (let i = 0; i < 200 && temps(pack).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      };
      try {
        const move = await post(new NextRequest(url(`/setup-api/files?dir=${encodeURIComponent(to)}`), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "move", paths: ["Shared/pack"] }),
        }));
        expect(upload.pending, as.username).toBeDefined();
        expect(move.status, as.username).toBe(409);
        expect((await move.json()).code, as.username).toBe("upload_in_progress");
      } finally {
        moveWindow.during = null;
        release();
      }
      expect((await upload.pending!).status, as.username).toBe(200);
      expect(fs.statSync(path.join(pack, "file.bin")).size, as.username).toBe(400 * KB);
      expect(temps(pack), as.username).toEqual([]);
    }
  });
});
