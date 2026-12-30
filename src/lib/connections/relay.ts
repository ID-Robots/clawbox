/**
 * A sign-in through the clawbox.com relay, the same at Microsoft and at Slack:
 * OAuth with PKCE and without a client secret. The service sends the owner's
 * browser to the relay, the relay sends it on to this box, and this box
 * exchanges the code with the verifier that only it has.
 * docs/agents/connections.md has the relay's contract.
 */
import crypto from "crypto";
import fs from "fs/promises";

import { encodeState } from "@/lib/google-connect";
import { nonEmpty, pendingPath, readPrivate, writePrivate, type Service } from "./store";

/** How long the owner has at the service. */
const SIGN_IN_MS = 10 * 60 * 1000;

interface Pending { state: string; verifier: string; expiresAt: number }

/** The sign-in that is out at the service; null when there is none, or its time is over. */
export async function readRelaySignIn(service: Service): Promise<Pending | null> {
  const raw = await readPrivate(pendingPath(service));
  const [state, verifier] = [nonEmpty(raw?.state), nonEmpty(raw?.verifier)];
  return state && verifier && typeof raw?.expiresAt === "number" && raw.expiresAt > Date.now() ? { state, verifier, expiresAt: raw.expiresAt } : null;
}

/** Start one, in place of any before it: what the service's page is asked with. `origin`: where the relay sends the browser back to. */
export async function beginRelaySignIn(service: Service, origin: string): Promise<{ state: string; code_challenge: string; code_challenge_method: "S256" }> {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const state = encodeState(origin, crypto.randomBytes(32).toString("base64url"));
  await writePrivate(pendingPath(service), { state, verifier, expiresAt: Date.now() + SIGN_IN_MS } satisfies Pending);
  return { state, code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
}

function sameText(a: string, b: string): boolean {
  const [one, two] = [Buffer.from(a), Buffer.from(b)];
  return one.length === two.length && crypto.timingSafeEqual(one, two);
}

/** The verifier for the answer the relay brought, once: whatever comes of it, this state opens nothing again. null, and the one that is waiting stays, for an answer to another sign-in. */
export async function takeRelaySignIn(service: Service, query: URLSearchParams): Promise<string | null> {
  const pending = await readRelaySignIn(service);
  if (!pending || !sameText(query.get("state") ?? "", pending.state)) return null;
  await fs.rm(pendingPath(service), { force: true });
  return pending.verifier;
}
