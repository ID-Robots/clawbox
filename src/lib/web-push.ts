/**
 * Web push to the owner's paired phones (TASK-3704): a notification when the
 * decision inbox gets a NEW entry (src/lib/coding-decision-notify.ts) and when
 * a solo coding run ends or a coding team settles (src/lib/coding-agent-notify.ts).
 * A tap opens that entry, run or team in the Coding Agent app (public/push-sw.js).
 *
 * node:crypto only, no web-push package:
 *
 *   keys     The box's VAPID key pair (RFC 8292), P-256, made on first use and
 *            kept in DATA_DIR/web-push-vapid.json, mode 0600. Only the public
 *            key ever leaves the box: the phone subscribes with it.
 *   payload  Encrypted for the phone's subscription keys, RFC 8291 aes128gcm.
 *            It is exactly {title, kind, id}: a fixed English title and the
 *            id, re-checked against its own shape. Never an ask, a choice, a
 *            task, a summary, a project name, chat text, file content or a
 *            secret — the push service relays it, the phone's lock screen shows it.
 *   who      The owner's paired phones that can still sign in and switched
 *            notifications on (the `push` of their row, src/lib/phone-pairing.ts).
 *   gone     A push service answering 404 or 410 has dropped the
 *            subscription: so does the box.
 *
 * Best effort and one-way: no internet, a timeout or any other answer is
 * skipped with at most one log line, which never names an endpoint or a key.
 * Never throws.
 */
import crypto from "crypto";
import fs from "fs";
import path, { untraced } from "@/lib/runtime-path";
import { DATA_DIR } from "@/lib/config-store";
import { DECISION_ID_RE } from "@/lib/coding-decision-state";
import { RUN_ID_RE, TEAM_ID_SHAPE } from "@/lib/coding-team-messages";
import { dropAllPairedDevicePush, dropPairedDevicePush, ownerPushDevices, type DevicePush } from "@/lib/phone-pairing";

export const VAPID_FILE = "web-push-vapid.json";
const VAPID_SUBJECT = "https://clawbox.com";
/** A VAPID token lives at most 24 h (RFC 8292); half that. */
const JWT_SECONDS = 12 * 60 * 60;
/** How long the push service keeps a notification for a phone that is offline. */
const TTL_SECONDS = 24 * 60 * 60;
const SEND_TIMEOUT_MS = 8_000;
const RECORD_SIZE = 4096;
const MAX_ENDPOINT_CHARS = 1024;

export type PushKind = "decision" | "run" | "team";

const ID_SHAPES: Record<PushKind, RegExp> = { decision: DECISION_ID_RE, run: RUN_ID_RE, team: TEAM_ID_SHAPE };

const TITLES: Record<PushKind, string> = {
  decision: "A coding decision is waiting for you",
  run: "A coding run has ended",
  team: "A coding team has ended",
};

export interface PushPayload {
  title: string;
  kind: PushKind;
  id: string;
}

/** The whole payload for `kind` and `id`, or null for an id not of its kind's shape. */
export function pushPayload(kind: PushKind, id: string): PushPayload | null {
  if (!Object.prototype.hasOwnProperty.call(ID_SHAPES, kind) || typeof id !== "string" || !ID_SHAPES[kind].test(id)) return null;
  return { title: TITLES[kind], kind, id };
}

// ── The subscription ────────────────────────────────────────────────────────

/** The push services browsers subscribe with; nothing else is ever POSTed to. */
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".push.services.mozilla.com", ".notify.windows.com"];

function pushEndpointAllowed(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port !== "") return false;
  const host = url.hostname.toLowerCase();
  return host === "fcm.googleapis.com" || PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function base64urlBytes(value: unknown): Buffer | null {
  if (typeof value !== "string") return null;
  const bare = value.replace(/=+$/, "");
  return /^[A-Za-z0-9_-]{1,200}$/.test(bare) ? Buffer.from(bare, "base64url") : null;
}

/**
 * A browser's PushSubscription JSON ({endpoint, keys:{p256dh, auth}}) when it
 * is one: an https endpoint on a known push service, a P-256 point and a
 * 16-byte auth secret. Null for anything else, so a client never makes the
 * box POST where it chooses.
 */
export function parsePushSubscription(input: unknown): DevicePush | null {
  if (typeof input !== "object" || input === null) return null;
  const { endpoint, keys } = input as { endpoint?: unknown; keys?: unknown };
  if (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT_CHARS || !pushEndpointAllowed(endpoint)) return null;
  if (typeof keys !== "object" || keys === null) return null;
  const point = base64urlBytes((keys as { p256dh?: unknown }).p256dh);
  const secret = base64urlBytes((keys as { auth?: unknown }).auth);
  if (!point || point.length !== 65 || point[0] !== 4 || !secret || secret.length !== 16) return null;
  try {
    crypto.ECDH.convertKey(point, "prime256v1");
  } catch {
    return null;
  }
  return { endpoint, p256dh: point.toString("base64url"), auth: secret.toString("base64url") };
}

// ── RFC 8291: the encrypted body ────────────────────────────────────────────

function hkdf(ikm: Buffer, salt: Buffer, info: Buffer, length: number): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, length));
}

/**
 * `plaintext` encrypted for a subscription's keys as one aes128gcm record.
 * `sender` and `salt` are fresh for every message; a test passes RFC 8291's.
 */
export function encryptPushPayload(
  plaintext: Buffer,
  keys: Pick<DevicePush, "p256dh" | "auth">,
  opts: { sender?: crypto.ECDH; salt?: Buffer } = {},
): Buffer {
  const uaPublic = Buffer.from(keys.p256dh, "base64url");
  const auth = Buffer.from(keys.auth, "base64url");
  let sender = opts.sender;
  if (!sender) {
    sender = crypto.createECDH("prime256v1");
    sender.generateKeys();
  }
  const asPublic = sender.getPublicKey();
  const salt = opts.salt ?? crypto.randomBytes(16);
  const ecdhSecret = sender.computeSecret(uaPublic);
  const ikm = hkdf(ecdhSecret, auth, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32);
  const cek = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  // 0x02: the last (and only) record, no padding.
  const sealed = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, sealed]);
}

// ── RFC 8292: the box's VAPID keys ──────────────────────────────────────────

interface VapidKeys {
  /** The uncompressed P-256 point, base64url: what the phone subscribes with. */
  publicKey: string;
  signer: crypto.KeyObject;
}

function keyFile(): string {
  return path.join(DATA_DIR, VAPID_FILE);
}

function signerFor(publicKey: string, d: string): crypto.KeyObject {
  const point = Buffer.from(publicKey, "base64url");
  if (point.length !== 65 || point[0] !== 4) throw new Error("not a P-256 point");
  return crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", d, x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
    format: "jwk",
  });
}

function readKeys(): VapidKeys | null {
  let raw: string;
  try {
    raw = fs.readFileSync(keyFile(), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
  try {
    const stored = JSON.parse(raw) as { publicKey?: unknown; privateKey?: unknown };
    if (typeof stored.publicKey !== "string" || typeof stored.privateKey !== "string") return null;
    return { publicKey: stored.publicKey, signer: signerFor(stored.publicKey, stored.privateKey) };
  } catch {
    // A file that does not parse signs nothing: a new pair replaces it.
    return null;
  }
}

/** A new pair, written beside the file and renamed in, 0600. */
function makeKeys(): VapidKeys {
  const jwk = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(String(jwk.x), "base64url"), Buffer.from(String(jwk.y), "base64url")]);
  const publicKey = point.toString("base64url");
  const file = keyFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = untraced(`${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify({ publicKey, privateKey: String(jwk.d) }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing left to tidy */ }
    throw err;
  }
  return { publicKey, signer: signerFor(publicKey, String(jwk.d)) };
}

let loading: Promise<VapidKeys> | null = null;

function vapidKeys(): Promise<VapidKeys> {
  if (!loading) {
    const attempt = Promise.resolve().then(async () => {
      const kept = readKeys();
      if (kept) return kept;
      // No pair to sign with (none yet, or its file unreadable as one): every
      // stored subscription was made with the lost key and would fail for good.
      await dropAllPairedDevicePush();
      return makeKeys();
    });
    loading = attempt;
    // A failure is not kept: the next notification tries again.
    attempt.catch(() => { if (loading === attempt) loading = null; });
  }
  return loading;
}

/** The box's VAPID public key, base64url — made on first use. Throws when it cannot be read or made. */
export async function vapidPublicKey(): Promise<string> {
  return (await vapidKeys()).publicKey;
}

function vapidJwt(audience: string, signer: crypto.KeyObject, now: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: audience, exp: Math.floor(now / 1000) + JWT_SECONDS, sub: VAPID_SUBJECT })}`;
  const signature = crypto.sign("sha256", Buffer.from(unsigned), { key: signer, dsaEncoding: "ieee-p1363" });
  return `${unsigned}.${signature.toString("base64url")}`;
}

// ── The send ────────────────────────────────────────────────────────────────

async function sendOne(sub: DevicePush, payload: Buffer, keys: VapidKeys, urgency: string): Promise<"ok" | "gone" | "failed"> {
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      TTL: String(TTL_SECONDS),
      Urgency: urgency,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      Authorization: `vapid t=${vapidJwt(new URL(sub.endpoint).origin, keys.signer, Date.now())}, k=${keys.publicKey}`,
    },
    body: new Uint8Array(encryptPushPayload(payload, sub)),
    redirect: "error",
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  await res.body?.cancel().catch(() => undefined);
  if (res.ok) return "ok";
  return res.status === 404 || res.status === 410 ? "gone" : "failed";
}

/**
 * Tell the owner's phones: a new decision-inbox entry, an ended run or a
 * settled team. Nothing happens before a phone switched notifications on.
 * Never throws.
 */
export async function notifyOwnerPhones(kind: PushKind, id: string): Promise<void> {
  try {
    const payload = pushPayload(kind, id);
    if (!payload) return;
    if ((await ownerPushDevices()).length === 0) return;
    const keys = await vapidKeys();
    // Read after the keys: a new pair has just dropped every subscription.
    const devices = await ownerPushDevices();
    if (devices.length === 0) return;
    const plaintext = Buffer.from(JSON.stringify(payload), "utf-8");
    const urgency = kind === "decision" ? "high" : "normal";
    let failed = 0;
    await Promise.all(devices.map(async ({ id: deviceId, push }) => {
      const sub = parsePushSubscription({ endpoint: push?.endpoint, keys: { p256dh: push?.p256dh, auth: push?.auth } });
      try {
        if (!sub) throw new Error("not a subscription");
        const result = await sendOne(sub, plaintext, keys, urgency);
        if (result === "gone") await dropPairedDevicePush(deviceId, sub.endpoint);
        else if (result === "failed") failed += 1;
      } catch {
        failed += 1;
      }
    }));
    if (failed > 0) console.warn(`[web-push] ${failed} of ${devices.length} phone notifications not delivered; skipped`);
  } catch {
    console.warn("[web-push] phone notifications skipped");
  }
}
