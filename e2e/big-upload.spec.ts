import { spawn, type ChildProcess } from "child_process";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { expect, test } from "@playwright/test";

/**
 * TASK-4279: an upload past the 10 MB Next keeps of a body for src/proxy.ts
 * arrives whole, or is refused. Only the built server cuts one, so this drives
 * the real one — a second copy of the build playwright.config.ts made, signed
 * in, on files of its own — over HTTP, without a page.
 */

const MB = 1024 * 1024;
const SECRET = "big-upload-e2e";
const OLD = "the file that was there before";
const root = path.join(os.tmpdir(), `clawbox-e2e-big-upload-${process.pid}`);
const files = path.join(root, "files");
const big = crypto.randomBytes(12 * MB);
let server: ChildProcess;
let port = 0;

const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, gen: 0 })).toString("base64url");
const cookie = `clawbox_session=${payload}.${crypto.createHmac("sha256", SECRET).update(payload).digest("hex")}`;
const sha256 = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");

type Answer = { status: number; body: string };

function send(method: string, target: string, headers: http.OutgoingHttpHeaders, body?: Buffer): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: target, headers: { ...(body && !headers["transfer-encoding"] ? { "content-length": body.length } : {}), ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const put = (name: string, body: Buffer, headers: http.OutgoingHttpHeaders = { cookie }) =>
  send("PUT", `/setup-api/files?dir=&name=${name}`, headers, body);

test.beforeAll(async () => {
  test.setTimeout(120_000);
  fs.rmSync(root, { recursive: true, force: true });
  for (const dir of ["data", "home", "files"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ setup_complete: true, password_configured: true }));
  fs.writeFileSync(path.join(root, "edition.env"), "CLAWBOX_EDITION=hermes\n");
  port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const free = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(free));
    });
  });
  server = spawn(process.execPath, [".next/standalone/server.js"], {
    stdio: "ignore",
    env: {
      PATH: process.env.PATH, NODE_ENV: "production", PORT: String(port), HOSTNAME: "127.0.0.1", SESSION_SECRET: SECRET,
      CLAWBOX_SKIP_BOOT_JOBS: "1", CLAWBOX_ROOT: root, HOME: path.join(root, "home"), FILES_ROOT: files,
      CLAWBOX_EDITION_FILE: path.join(root, "edition.env"), GATEWAY_PORT: "9",
    },
  });
  await expect.poll(() => send("GET", "/setup-api/setup/status", {}).then((r) => r.status, () => 0), { timeout: 60_000 }).toBe(200);
});

test.afterAll(() => {
  server?.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

test.beforeEach(() => {
  for (const name of fs.readdirSync(files)) fs.rmSync(path.join(files, name), { recursive: true });
  fs.writeFileSync(path.join(files, "old.bin"), OLD);
});

/** What a refused upload leaves: the old file as it was, and nothing beside it. */
function expectUntouched() {
  expect(fs.readdirSync(files).filter((name) => !["Documents", "Downloads", "Desktop"].includes(name))).toEqual(["old.bin"]);
  expect(fs.readFileSync(path.join(files, "old.bin"), "utf8")).toBe(OLD);
}

test("a 12 MB file is stored byte for byte, over the one of that name", async () => {
  expect(await put("old.bin", big)).toMatchObject({ status: 200 });
  expect(sha256(fs.readFileSync(path.join(files, "old.bin")))).toBe(sha256(big));
});

test("a 12 MB file whose length is not declared arrives whole too", async () => {
  const answer = await put("old.bin", big, { cookie, "transfer-encoding": "chunked" });
  expect(answer.status).toBe(200);
  expect(sha256(fs.readFileSync(path.join(files, "old.bin")))).toBe(sha256(big));
});

test("a 12 MB chat attachment arrives whole", async () => {
  const boundary = "big-upload";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.png"\r\nContent-Type: image/png\r\n\r\n`),
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), big,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const answer = await send("POST", "/setup-api/chat/attachments", { cookie, "content-type": `multipart/form-data; boundary=${boundary}` }, body);
  expect(answer.status, answer.body).toBe(200);
  expect(sha256(fs.readFileSync(JSON.parse(answer.body).path).subarray(8))).toBe(sha256(big));
});

test("a body shorter than its Content-Length is an error and changes nothing", async () => {
  const answer = await new Promise<string>((resolve, reject) => {
    let text = "";
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`PUT /setup-api/files?dir=&name=old.bin HTTP/1.1\r\nHost: localhost\r\nCookie: ${cookie}\r\nContent-Length: ${big.length}\r\n\r\n`);
      socket.end(big.subarray(0, 11 * MB));
    });
    socket.on("data", (chunk) => { text += chunk; }).on("close", () => resolve(text)).on("error", reject);
  });
  expect(answer).toMatch(/^HTTP\/1\.1 400 /);
  await expect.poll(() => fs.readdirSync(files).some((name) => name.endsWith(".part"))).toBe(false);
  expectUntouched();
});

test("a big upload is refused exactly as a small one: no session, a forged one, another origin, another host", async () => {
  const small = Buffer.from("x");
  const origin = "http://elsewhere.example";
  const cases: Array<[http.OutgoingHttpHeaders, number, string]> = [
    [{}, 401, "Authentication required"],
    [{ cookie: `${cookie}0` }, 401, "Authentication required"],
    [{ cookie, origin }, 403, "cross_origin"],
    [{ cookie, host: "elsewhere.example" }, 403, "host_not_allowed"],
  ];
  for (const [headers, status, words] of cases) {
    const answer = await put("old.bin", big, headers);
    expect(answer).toEqual(await put("old.bin", small, headers));
    expect(answer.status).toBe(status);
    expect(answer.body).toContain(words);
  }
  expectUntouched();
});

test("no other spelling of the address, and no other method, gets past the sign-in with a big body", async () => {
  const buildId = fs.readFileSync(".next/BUILD_ID", "utf8").trim();
  const length = { "content-length": String(big.length) };
  for (const target of ["/setup-api/files/", "/Setup-api/files", "/setup-api/files.rsc", "/setup-api//files", "/setup-api/files%2f",
    `/_next/data/${buildId}/setup-api/files.json`, "/setup-api/files/old.bin", "/setup-api/chat/attachments/"]) {
    for (const method of ["GET", "PUT", "POST"]) {
      const answer = await send(method, `${target}?dir=&name=old.bin`, length, big);
      expect([307, 308, 401, 404, 405], `${method} ${target} ${answer.body.slice(0, 80)}`).toContain(answer.status);
      expect(answer.body).not.toContain("old.bin\"");
    }
  }
  expect((await send("GET", "/setup-api/files?dir=", length, big)).status).toBe(401);
  expectUntouched();
});
