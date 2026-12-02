/**
 * @vitest-environment node
 *
 * The owner's proof on a project app's own requests (scripts/app-proxy-token.js)
 * and the rewrite that keeps a window's requests under it (src/lib/app-proxy.ts).
 */
import { describe, expect, it } from "vitest";
import { APP_TOKEN_TTL_S, mintAppToken, splitAppTokenPath, verifyAppToken } from "../../../scripts/app-proxy-token.js";
import { isAppRewritableType, rewriteAppBase, rewriteAppBaseStream } from "@/lib/app-proxy";

const SECRET = "unit-secret";
const NOW = 1_800_000_000_000;
const facts = (extra: Partial<Parameters<typeof verifyAppToken>[1]> = {}) => ({
  secret: SECRET, appId: "notes", sessionGen: 2, owner: "clawbox", users: new Map([["alice", "0123456789abcdef"]]), now: NOW, ...extra,
});

describe("the app token", () => {
  it("speaks for the session that minted it, for that app, until the earlier of its own cap and the session's end", () => {
    const nowS = NOW / 1000;
    const owner = mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: nowS + 86_400 * 30, gen: 2 }, now: NOW });
    expect(verifyAppToken(owner, facts())).toEqual({ username: "clawbox", isOwner: true, exp: Math.floor((nowS + APP_TOKEN_TTL_S) / 3600) * 3600 });
    expect(verifyAppToken(owner, facts({ now: NOW + (APP_TOKEN_TTL_S - 3600) * 1000 }))).not.toBeNull();
    expect(verifyAppToken(owner, facts({ now: NOW + APP_TOKEN_TTL_S * 1000 }))).toBeNull();
    // Opened again within the hour: the same address, so the browser's cache of the app's files still applies.
    expect(mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: nowS + 86_400 * 30 }, now: NOW + 1000 })).toBe(owner);
    const short = mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: nowS + 60 }, now: NOW });
    expect(verifyAppToken(short, facts({ now: NOW + 61_000 }))).toBeNull();

    const alice = mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: nowS + 600, u: "alice", sv: "0123456789abcdef" }, now: NOW });
    expect(verifyAppToken(alice, facts())).toEqual({ username: "alice", isOwner: false, exp: nowS + 600 });
    // A reset or removed user's token dies with their sessions.
    expect(verifyAppToken(alice, facts({ users: new Map([["alice", "fedcba9876543210"]]) }))).toBeNull();
    expect(verifyAppToken(alice, facts({ users: new Map() }))).toBeNull();
  });

  it("is refused for another app, after a password change, without the secret, edited or malformed", () => {
    const t = mintAppToken({ secret: SECRET, appId: "notes", sessionGen: 2, claims: { exp: NOW / 1000 + 600 }, now: NOW });
    expect(verifyAppToken(t, facts({ appId: "other" }))).toBeNull();
    expect(verifyAppToken(t, facts({ sessionGen: 3 }))).toBeNull();
    expect(verifyAppToken(t, facts({ secret: "" }))).toBeNull();
    expect(verifyAppToken(t, facts({ secret: "another-secret" }))).toBeNull();
    const [, sig] = t.split(".");
    expect(verifyAppToken(`${Buffer.from(JSON.stringify({ a: "notes", exp: NOW / 1000 + 9e6, gen: 2 })).toString("base64url")}.${sig}`, facts())).toBeNull();
    for (const junk of ["", ".", "abc", `${t}x`, t.replace(".", "..")]) expect(verifyAppToken(junk, facts()), junk).toBeNull();
  });

  it("is found in a window's path, and nowhere else", () => {
    expect(splitAppTokenPath("/apps/notes/~s/abc.def/api/x")).toEqual({ id: "notes", token: "abc.def", rest: "/api/x" });
    expect(splitAppTokenPath("/apps/notes/~s/abc.def")).toEqual({ id: "notes", token: "abc.def", rest: "" });
    expect(splitAppTokenPath("/apps/notes/~s/")).toEqual({ id: "notes", token: "", rest: "" });
    for (const p of ["/apps/notes/api/~s/abc", "/apps/no.tes/~s/abc", "/setup-api/~s/abc", "/apps/notes"]) expect(splitAppTokenPath(p), p).toBeNull();
  });
});

async function streamed(chunks: string[], appId: string, token: string): Promise<string> {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(rewriteAppBaseStream(body, appId, token)).text();
}

describe("the window's rewrite", () => {
  const T = "tok.sig";
  const SOURCE = 'import"/apps/notes/a.js";const base="/apps/notes",x=\'/apps/notes?x\',y=`/apps/notes#h`;/apps/notes2/;/apps/notes.json;/apps/notes/~s/old/;é/apps/notes';
  const EXPECTED = `import"/apps/notes/~s/${T}/a.js";const base="/apps/notes/~s/${T}",x='/apps/notes/~s/${T}?x',y=\`/apps/notes/~s/${T}#h\`;/apps/notes2/;/apps/notes.json;/apps/notes/~s/old/;é/apps/notes/~s/${T}`;

  it("rewrites the app's own base path, whole segments only, and never twice", () => {
    expect(rewriteAppBase(SOURCE, "notes", T)).toBe(EXPECTED);
  });

  it("gives the same answer however the body is split into chunks", async () => {
    for (let i = 0; i <= SOURCE.length; i++) {
      for (const j of [i, Math.min(SOURCE.length, i + 3), Math.min(SOURCE.length, i + 11)]) {
        expect(await streamed([SOURCE.slice(0, i), SOURCE.slice(i, j), SOURCE.slice(j)], "notes", T), `${i}/${j}`).toBe(EXPECTED);
      }
    }
    // A UTF-8 character split across chunks, and a byte-order mark, come through intact.
    const bytes = new TextEncoder().encode("﻿é/apps/notes/");
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes.slice(0, 4)); c.enqueue(bytes.slice(4)); c.close(); } });
    expect(new Uint8Array(await new Response(rewriteAppBaseStream(body, "notes", T)).arrayBuffer())).toEqual(new TextEncoder().encode(`﻿é/apps/notes/~s/${T}/`));
  });

  it("holds nothing back that cannot be the start of a reference, so a stream keeps streaming", async () => {
    const encoder = new TextEncoder();
    let push!: (s: string) => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { push = (s) => c.enqueue(encoder.encode(s)); } });
    const reader = rewriteAppBaseStream(body, "notes", T).getReader();
    push("data: 1\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n");
    push("data: /apps/notes/x\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(`data: /apps/notes/~s/${T}/x\n\n`);
    void reader.cancel();
  });

  it("touches the app's markup and code, never its data", () => {
    for (const t of ["text/html", "text/html; charset=iso-8859-1", "text/css", "text/javascript", "application/javascript", "application/manifest+json", "text/x-component", "image/svg+xml"]) {
      expect(isAppRewritableType(t), t).toBe(true);
    }
    for (const t of [null, "", "application/json", "text/plain", "text/event-stream", "text/csv", "image/png", "application/octet-stream", "font/woff2", "application/wasm", "video/mp4"]) {
      expect(isAppRewritableType(t), String(t)).toBe(false);
    }
  });

  it("leaves every other byte as it was, whatever the encoding", async () => {
    const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x20, ...new TextEncoder().encode("/apps/notes/x"), 0xff]);
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(latin1.slice(0, 6)); c.enqueue(latin1.slice(6)); c.close(); } });
    expect(new Uint8Array(await new Response(rewriteAppBaseStream(body, "notes", T)).arrayBuffer())).toEqual(
      Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x20, ...new TextEncoder().encode(`/apps/notes/~s/${T}/x`), 0xff]),
    );
  });
});
