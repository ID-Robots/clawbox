/**
 * What the three coding Machines routes share
 * (src/app/setup-api/coding-agent/machines/): who may call them, how a body is
 * read and how a refusal is said. A route file may export only its handlers,
 * so this lives here.
 *
 * WHO: the OWNER's browser session or the MCP bearer — the settings route's
 * rule (src/app/setup-api/coding-agent/settings/route.ts). A signed-in
 * non-owner gets 403 `owner_only`. A coding run's own bearer only reads (GET):
 * a remove or a test is the owner's session or the ASSISTANT's bearer. No
 * answer ever carries a key.
 *
 * OFF: while the owner's Remote machines switch is off, every route answers
 * 409 `machines_off` after the caller is admitted, before any machine, ledger
 * or budget file is read.
 */
import { NextResponse } from "next/server";
import { getMachinesEnabled } from "@/lib/coding-agent";
import { MachineError } from "@/lib/coding-machines";
import { MACHINES_OFF_KIND, MACHINES_OFF_REFUSAL } from "@/lib/coding-machines-placement";
import { isMcpRunBearer, verifyAssistantMcpBearer } from "@/lib/mcp-token";
import { personSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

const NO_STORE = { "cache-control": "no-store" } as const;

/** A body this large is not a machine: the largest field is a private key of at most 8,000 characters. */
const MAX_BODY_BYTES = 32 * 1024;

export function machineAnswer(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export function machineRefusal(error: string, kind: string, status: number, extra: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json({ ...extra, error, kind }, { status, headers: NO_STORE });
}

/** Null when the caller may use the Machines routes and they are on; the refusal otherwise. */
export async function admitMachines(request: Request): Promise<NextResponse | null> {
  const who = await personSession(request);
  if (who && !who.isOwner) {
    return machineRefusal("Only the box owner can manage the coding agent's machines.", "owner_only", 403);
  }
  // A coding run's own bearer reads (coding_machine_list, in the read-only tools
  // a project may hand its runs) and nothing more: a remove can end EC2
  // instances and a test acts on a host with its stored key.
  const bearer = request.headers.get("authorization");
  if (!who && !(verifyAssistantMcpBearer(bearer) || (request.method === "GET" && isMcpRunBearer(bearer)))) {
    return machineRefusal("Managing the coding agent's machines needs the owner's browser session or the box's own agent.", "owner_only", 403);
  }
  if (!isSameOriginRequest(request)) {
    return machineRefusal("Managing the coding agent's machines only works from this ClawBox's own pages.", "cross_origin", 403);
  }
  if (!(await getMachinesEnabled())) return machineRefusal(MACHINES_OFF_REFUSAL, MACHINES_OFF_KIND, 409);
  return null;
}

/** The JSON object a POST carries, or the refusal. */
export async function machineBody(request: Request): Promise<Record<string, unknown> | NextResponse> {
  const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return machineRefusal("That request is too large.", "too_large", 413);
  // Read in chunks and counted in BYTES: a body with no Content-Length is cut
  // off at the limit, never read whole first.
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    const reader = request.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return machineRefusal("That request is too large.", "too_large", 413);
      }
      chunks.push(value);
    }
  } catch {
    return machineRefusal("Invalid request body", "invalid", 400);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return machineRefusal("Invalid request body", "invalid", 400);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // answered below
  }
  return machineRefusal("Invalid request body", "invalid", 400);
}

/** A thrown error as the answer. A MachineError says what the owner can do; anything else is said without detail. */
export function machineFailure(err: unknown, what: string): NextResponse {
  if (err instanceof MachineError) {
    return machineRefusal(err.message, err.kind, err.status, { ...(err.field ? { field: err.field } : {}), ...(err.kept ? { kept: err.kept } : {}) });
  }
  console.error(`[coding-machines] ${what} failed`);
  return machineRefusal(`This ClawBox could not ${what}.`, "failed", 500);
}
