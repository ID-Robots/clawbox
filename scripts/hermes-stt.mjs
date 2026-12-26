#!/usr/bin/env node
/**
 * hermes-stt.mjs <api base> <audio file> — the transcript of one voice note, on stdout.
 *
 * Hermes runs this for every Telegram, WhatsApp or Discord voice note:
 * scripts/register-mcp.sh registers it as the `clawbox` command provider of
 * Hermes' own `stt` config. It asks the route the chat microphone uses, so the
 * engine the owner chose, its fallback and the local-only AI lock are read for
 * each voice note, and Hermes' config holds no engine, address or credential.
 *
 * Any failure is a non-zero exit with the reason on stderr: Hermes logs it and
 * tells the assistant that the voice note could not be transcribed.
 */
import { openAsBlob, readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

// Under the 300 s of silence after which Hermes stops a command provider.
const TIMEOUT_MS = 290_000;

try {
  const [base, file] = process.argv.slice(2);
  const token = readFileSync(fileURLToPath(new URL("../data/.mcp-token", import.meta.url)), "utf8").trim();
  const form = new FormData();
  form.set("file", await openAsBlob(file), basename(file));
  const res = await fetch(`${base}/setup-api/chat/transcribe`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json();
  if (!res.ok || typeof body.text !== "string") throw new Error(body.error || `HTTP ${res.status}`);
  process.stdout.write(body.text);
} catch (err) {
  // One line: the reason can hold an answer from the owner's own speech server.
  console.error(`hermes-stt: ${String(err instanceof Error ? err.message : err).replace(/\s+/g, " ")}`);
  process.exitCode = 1;
}
