/**
 * The ClawBox AI service's `live/*` addresses, as its contract words them, for
 * a box that opens a live call: one call per account, its own clock, the end
 * that may take longer, and the documented refusals. Nothing is dialled: the
 * SDP answer comes from `answer`.
 */

export const LIVE_BASE = "https://live.example/api/ai";

type Refusal = { status: number; code: string };

export class FakeClawboxAiLive {
  /** Off, the addresses answer like any other unknown one. */
  on = true;
  /** What a start would be refused with right now; also what the state says then. */
  refusal: Refusal | null = null;
  planSeconds = 780;
  creditSeconds = 0;
  resetsAt: string | null = "2026-12-31T00:00:00.000Z";
  heldSeconds = 300;
  callSeconds = 2000;
  /** How many times an end is only `ending` before it is over. */
  endsAfter = 0;
  call: { id: string; startedAt: number } | null = null;
  ended = new Set<string>();
  answer: (offer: string) => string | Promise<string> = () => "v=0 the answer";
  /** Runs before an answer goes out: a test makes one late, or lost. */
  before: (method: string, path: string) => void | Promise<void> = () => {};
  /** Every request, without what authorised it. */
  requests: { method: string; path: string; type: string | null; body: string; authorised: boolean }[] = [];
  private calls = 0;

  constructor(private readonly token: string) {}

  of(method: string, path = "") {
    return this.requests.filter((request) => request.method === method && request.path.startsWith(path));
  }
  get starts() { return this.of("POST", "live/sessions").filter((request) => request.path === "live/sessions"); }
  get ends() { return this.requests.filter((request) => request.path.endsWith("/end")); }

  private refuse({ status, code }: Refusal) {
    return this.json({ error: { message: `Refused: ${code}`, type: code, code } }, status);
  }
  private json(body: unknown, status = 200) {
    return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
  }

  async handle(method: string, path: string, headers: Headers, body: string): Promise<Response> {
    const sent = headers.get("x-clawbox-token") ?? headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    this.requests.push({ method, path, type: headers.get("content-type"), body, authorised: sent === this.token });
    if (!this.on) return this.refuse({ status: 404, code: "not_found" });
    if (!sent) return this.refuse({ status: 401, code: "missing_token" });
    if (sent !== this.token) return this.refuse({ status: 403, code: "invalid_token" });

    if (method === "GET" && path === "live/sessions") {
      const answer = this.state();
      await this.before(method, path);
      return this.json(answer);
    }
    if (method === "POST" && path === "live/sessions") {
      if (headers.get("content-type") !== "application/sdp") return this.refuse({ status: 415, code: "unsupported_media_type" });
      if (body.length > 64 * 1024) return this.refuse({ status: 413, code: "request_too_large" });
      if (!body.startsWith("v=0")) return this.refuse({ status: 400, code: "invalid_offer" });
      const refusal = this.refusal ?? (this.call ? { status: 409, code: "live_call_active" } : null);
      if (refusal) return this.refuse(refusal);
      const call = (this.call = { id: `lc_${++this.calls}`, startedAt: Date.now() });
      const sdp = await this.answer(body);
      await this.before(method, path);
      return this.json({ id: call.id, sdp }, 201);
    }
    const end = /^live\/sessions\/([^/]+)\/end$/.exec(path);
    if (method === "POST" && end) {
      const id = end[1];
      if (this.call?.id !== id && !this.ended.has(id)) return this.refuse({ status: 404, code: "live_call_not_found" });
      if (this.call?.id === id && this.endsAfter-- > 0) return this.json({ id, status: "ending", seconds: null }, 202);
      if (this.call?.id === id) this.call = null;
      this.ended.add(id);
      return this.json({ id, status: "ended", seconds: 42 });
    }
    return this.refuse({ status: 404, code: "not_found" });
  }

  state() {
    const refusal = this.refusal ?? (this.call ? { status: 409, code: "live_call_active" } : null);
    return {
      available: !refusal,
      code: refusal?.code ?? null,
      message: refusal ? `Refused: ${refusal.code}` : null,
      allowance: { period: "week", limitSeconds: 1000, usedSeconds: 1000 - this.planSeconds, remainingSeconds: this.planSeconds, resetsAt: this.resetsAt },
      credits: { centsPerMinute: 1, remainingSeconds: this.creditSeconds },
      call: this.call ? { id: this.call.id, seconds: Math.floor((Date.now() - this.call.startedAt) / 1000), heldSeconds: this.heldSeconds } : null,
      limits: { callSeconds: this.callSeconds, callsPerHour: 3 },
    };
  }

  /** As the box's `fetch`: only this service is reachable. */
  fetch = async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const address = String(url);
    if (!address.startsWith(`${LIVE_BASE}/`)) throw new TypeError(`fetch failed: ${address}`);
    const answer = this.handle(init.method ?? "GET", address.slice(LIVE_BASE.length + 1), new Headers(init.headers), String(init.body ?? ""));
    const { signal } = init;
    if (!signal) return answer;
    return await Promise.race([answer, new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })]);
  };
}
