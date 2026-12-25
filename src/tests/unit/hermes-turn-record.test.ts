import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  buildTurnFromRows,
  hermesSessionStored,
  pickBillingProvider,
  readHermesBillingProvider,
  readHermesTurn,
  readHermesUsageMarks,
  withHermesStateHome,
} from "@/lib/harness/hermes-turn-record";

/**
 * The turn, read back from the agent's own record instead of its console.
 *
 * EVERY FIXTURE HERE IS REAL. They are the rows `~/.hermes/state.db` actually
 * held on the bench box (2026-08-23, deepseek-v4-flash via the clawai provider)
 * after running the exact argv the chat route builds:
 *
 *   hermes chat -q "Hey" -Q -m deepseek-v4-flash --provider clawai
 *
 * That matters because the console output for the same turn is NOT clean — it
 * carries the monologue twice inside a frame that is never closed — and the
 * whole reason this module exists is that the database is. Fixtures invented
 * from the schema would not have shown that.
 */

/**
 * The "Hey" turn from `messages` (ids 199-200).
 *
 * One clause is REDACTED: the captured monologue quoted a private value out of
 * the bench box owner's agent profile, and this repository is public. Nothing
 * else is altered, and the redaction changes nothing the tests turn on — they
 * assert on structure and on how many times a passage appears, not on its
 * words.
 */
const HEY_REASONING =
  'The user just said "Hey" - a simple greeting. I should respond warmly and briefly,'
  + " maybe mention I'm ready to help. No need for tools here. The user profile mentions"
  + " something private, but that's not relevant to a greeting. Just respond"
  + " naturally and concisely, in plain text since this is CLI.";

const HEY_ROWS = [
  { id: 199, role: "user", content: "Hey" },
  {
    id: 200,
    role: "assistant",
    content: "Hey! What can I help you with today?",
    // BOTH columns are populated by this provider, with the SAME text. This is
    // the duplication at its source — the CLI prints one of them live and the
    // other as a recap, which is how it reached the bubble twice.
    reasoning: HEY_REASONING,
    reasoning_content: HEY_REASONING,
    finish_reason: "stop",
  },
];

/** The `uname -sr` turn, verbatim from `messages` (ids 201-204). */
const TOOL_ROWS = [
  {
    id: 201,
    role: "user",
    content: "Run the shell command 'uname -sr' and tell me exactly what it printed.",
  },
  {
    id: 202,
    role: "assistant",
    content: "",
    tool_calls: JSON.stringify([
      {
        id: "call_00_TqRNw8iwWzxQpBfiTVph1791",
        call_id: "call_00_TqRNw8iwWzxQpBfiTVph1791",
        type: "function",
        function: { name: "terminal", arguments: '{"command": "uname -sr"}' },
      },
    ]),
    reasoning: "The user wants me to run 'uname -sr'. Let me run it.",
    reasoning_content: "The user wants me to run 'uname -sr'. Let me run it.",
    finish_reason: "tool_calls",
  },
  {
    id: 203,
    role: "tool",
    content: '{"output": "Linux 5.15.185-tegra", "exit_code": 0, "error": null}',
    tool_call_id: "call_00_TqRNw8iwWzxQpBfiTVph1791",
    tool_name: "terminal",
  },
  {
    id: 204,
    role: "assistant",
    content: "It printed:\n\nLinux 5.15.185-tegra\n\nSo the kernel is Linux 5.15.185.",
    finish_reason: "stop",
  },
];

describe("buildTurnFromRows", () => {
  it("returns the answer WITHOUT the monologue", () => {
    const turn = buildTurnFromRows(HEY_ROWS);
    expect(turn?.text).toBe("Hey! What can I help you with today?");
    expect(turn?.text).not.toContain("The user just said");
  });

  it("returns the monologue ONCE even though both columns carry it", () => {
    const turn = buildTurnFromRows(HEY_ROWS);
    expect(turn?.reasoning).toBe(HEY_REASONING);
    // The bug in one assertion: the monologue used to be pasted into the bubble
    // twice, so the phrase it opens with appeared twice too.
    const occurrences = turn?.reasoning?.split("The user just said").length ?? 0;
    expect(occurrences - 1).toBe(1);
  });

  it("claims no reasoning when the row has none", () => {
    const turn = buildTurnFromRows([
      { id: 1, role: "user", content: "hi" },
      { id: 2, role: "assistant", content: "hello" },
    ]);
    expect(turn).toEqual({ text: "hello" });
    expect(turn).not.toHaveProperty("reasoning");
  });

  it("reads a tool turn: final answer, its thinking, and the step it took", () => {
    const turn = buildTurnFromRows(TOOL_ROWS);
    expect(turn?.text).toBe(
      "It printed:\n\nLinux 5.15.185-tegra\n\nSo the kernel is Linux 5.15.185.",
    );
    expect(turn?.reasoning).toContain("Let me run it.");
    expect(turn?.toolCalls).toEqual([
      { name: "terminal", detail: "uname -sr", status: "ok" },
    ]);
  });

  it("marks a failed step from the tool's own result", () => {
    const rows = structuredClone(TOOL_ROWS);
    rows[2].content = '{"output": "", "exit_code": 127, "error": "not found"}';
    expect(buildTurnFromRows(rows)?.toolCalls?.[0].status).toBe("error");
  });

  it("leaves status off a call whose result was never recorded", () => {
    const rows = structuredClone(TOOL_ROWS).filter((row) => row.role !== "tool");
    const call = buildTurnFromRows(rows)?.toolCalls?.[0];
    expect(call?.name).toBe("terminal");
    expect(call).not.toHaveProperty("status");
  });

  it("reads only the LAST turn out of a resumed session", () => {
    // --resume replays the whole conversation into this table. Only the tail
    // belongs to the run that just finished, and an earlier answer must never
    // be served as this one's.
    const turn = buildTurnFromRows([...HEY_ROWS, ...TOOL_ROWS]);
    expect(turn?.text).toContain("Linux 5.15.185-tegra");
    expect(turn?.text).not.toContain("What can I help you with");
    expect(turn?.reasoning).not.toContain("a simple greeting");
  });

  it("returns null when the turn has no answer, so the caller keeps the console text", () => {
    expect(buildTurnFromRows([])).toBeNull();
    expect(buildTurnFromRows([{ id: 1, role: "user", content: "Hey" }])).toBeNull();
    // A turn cut short after the tool call and before the reply: there is no
    // answer to show, and an empty bubble is worse than the console's.
    expect(buildTurnFromRows(TOOL_ROWS.slice(0, 3))).toBeNull();
  });

  it("survives a tool_calls column it cannot parse", () => {
    const rows = structuredClone(TOOL_ROWS);
    rows[1].tool_calls = "{not json";
    const turn = buildTurnFromRows(rows);
    expect(turn?.text).toContain("Linux 5.15.185-tegra");
    expect(turn).not.toHaveProperty("toolCalls");
  });

  it("summarises multi-argument calls as compact JSON, and bounds the length", () => {
    const rows = [
      { id: 1, role: "user", content: "go" },
      {
        id: 2,
        role: "assistant",
        content: "done",
        tool_calls: JSON.stringify([
          { id: "a", type: "function", function: { name: "web", arguments: '{"q":"cats","n":3}' } },
          {
            id: "b",
            type: "function",
            function: { name: "file", arguments: JSON.stringify({ path: "x".repeat(500) }) },
          },
        ]),
      },
    ];
    const calls = buildTurnFromRows(rows)?.toolCalls ?? [];
    expect(calls[0]).toMatchObject({ name: "web", detail: '{"q":"cats","n":3}' });
    expect(calls[1].detail?.length).toBeLessThanOrEqual(160);
    expect(calls[1].detail?.endsWith("…")).toBe(true);
  });

  it("keeps a tool loop's DISTINCT thoughts but never repeats one", () => {
    const rows = [
      { id: 1, role: "user", content: "go" },
      { id: 2, role: "assistant", content: "", reasoning: "First I check.", reasoning_content: "First I check." },
      { id: 3, role: "assistant", content: "", reasoning: "First I check." },
      { id: 4, role: "assistant", content: "Done.", reasoning: "Now I answer." },
    ];
    expect(buildTurnFromRows(rows)?.reasoning).toBe("First I check.\n\nNow I answer.");
  });

  it("joins an answer the agent split across turns of one run", () => {
    const rows = [
      { id: 1, role: "user", content: "go" },
      { id: 2, role: "assistant", content: "Working on it." },
      { id: 3, role: "assistant", content: "All done." },
    ];
    expect(buildTurnFromRows(rows)?.text).toBe("Working on it.\n\nAll done.");
  });
});

/**
 * The reader against a REAL SQLite file, not a fixture array.
 *
 * `buildTurnFromRows` above proves the rules; this proves the half a unit test
 * usually cannot — that the SQL names columns this schema actually has. Those
 * names are the coupling to the agent's private store, and a test that mocked
 * them would pass forever while the feature was dead on the device.
 *
 * The schema below is `messages` as `~/.hermes/state.db` declared it on the
 * bench box (2026-08-23), trimmed to the columns this module reads.
 */
describe("readHermesTurn against a real state.db", () => {
  let home: string;
  let available = true;

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-statedb-"));
    process.env.HERMES_HOME = home;
    try {
      // Variable specifier: `@types/node` here has no declaration for the
      // module, and this test is about the runtime, not the types.
      const specifier = "node:sqlite";
      const { DatabaseSync } = await import(specifier);
      const db = new DatabaseSync(path.join(home, "state.db"));
      db.exec(`CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        tool_call_id TEXT,
        tool_calls TEXT,
        tool_name TEXT,
        timestamp REAL NOT NULL,
        finish_reason TEXT,
        reasoning TEXT,
        reasoning_content TEXT
      )`);
      const insert = db.prepare(
        "INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name,"
        + " timestamp, finish_reason, reasoning, reasoning_content)"
        + " VALUES (?,?,?,?,?,?,?,?,?,?)",
      );
      const think = "The user wants uname. Let me run it.";
      insert.run("s1", "user", "run uname -sr", null, null, null, 1, null, null, null);
      insert.run(
        "s1", "assistant", "", null,
        JSON.stringify([{ id: "c1", type: "function", function: { name: "terminal", arguments: '{"command": "uname -sr"}' } }]),
        null, 2, "tool_calls", think, think,
      );
      insert.run(
        "s1", "tool", '{"output": "Linux 5.15.185-tegra", "exit_code": 0, "error": null}',
        "c1", null, "terminal", 3, null, null, null,
      );
      insert.run("s1", "assistant", "It printed Linux 5.15.185-tegra.", null, null, null, 4, "stop", null, null);
      // A DIFFERENT session must not leak into this one's turn.
      insert.run("s2", "user", "other", null, null, null, 5, null, null, null);
      insert.run("s2", "assistant", "other answer", null, null, null, 6, "stop", null, null);
      db.close();
    } catch {
      // Node without `node:sqlite`. The module is built to degrade on exactly
      // this, and the degradation is asserted below rather than skipped.
      available = false;
    }
  });

  afterEach(() => {
    delete process.env.HERMES_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("reads the turn back through the real schema", async () => {
    const turn = await readHermesTurn("s1");
    if (!available) {
      // No SQLite: the contract is null, so the route keeps its console text.
      expect(turn).toBeNull();
      return;
    }
    expect(turn?.text).toBe("It printed Linux 5.15.185-tegra.");
    expect(turn?.reasoning).toBe("The user wants uname. Let me run it.");
    expect(turn?.toolCalls).toEqual([{ name: "terminal", detail: "uname -sr", status: "ok" }]);
  });

  it("does not read another session's turn", async () => {
    const turn = await readHermesTurn("s2");
    if (!available) return;
    expect(turn?.text).toBe("other answer");
  });

  it("returns null — never throws — for a session that is not there", async () => {
    await expect(readHermesTurn("nope")).resolves.toBeNull();
  });

  it("returns null for an empty session id without touching the disk", async () => {
    await expect(readHermesTurn("")).resolves.toBeNull();
  });

  it("returns null rather than throwing when the database is missing", async () => {
    process.env.HERMES_HOME = path.join(home, "gone");
    await expect(readHermesTurn("s1")).resolves.toBeNull();
  });

  it("reads a member of staff's turn from their own profile's store, inside the turn's scope only", async () => {
    // Their conversation lives in their profile's state.db (TASK-2444): the
    // box's own store is pointed somewhere empty, the scope names theirs.
    process.env.HERMES_HOME = path.join(home, "gone");
    const turn = await withHermesStateHome(home, () => readHermesTurn("s1"));
    if (available) expect(turn?.text).toBe("It printed Linux 5.15.185-tegra.");
    // The scope follows the turn's own awaits, and ends with it.
    const later = await withHermesStateHome(home, async () => {
      await new Promise((r) => setTimeout(r, 1));
      return readHermesTurn("s2");
    });
    if (available) expect(later?.text).toBe("other answer");
    await expect(readHermesTurn("s1")).resolves.toBeNull();
    // No home: the box's own store, as before.
    await expect(withHermesStateHome(undefined, () => readHermesTurn("s1"))).resolves.toBeNull();
  });
});

/**
 * The picture the agent drew, from the rows the live box actually stored.
 *
 * Captured on 2026-08-24 from a linked device running the ClawBox AI image
 * backend, session `20260824_212159_ecf214`, rows 597-600, after:
 *
 *   hermes chat -q "Draw a picture of a blue robot crab waving, simple flat
 *                   vector icon on a white background." -Q
 *
 * The shape is the point: the tool result carries the path as JSON, and the
 * assistant's own reply carries it only as PROSE. Nothing but this row knows
 * what was drawn in a form a program can use.
 */
const DREW_ROWS = [
  { id: 597, role: "user", content: "Draw a picture of a blue robot crab waving, simple flat vector icon on a white background." },
  {
    id: 598,
    role: "assistant",
    content: "",
    tool_calls: JSON.stringify([
      {
        id: "toolu_011GqvyDcduViT23k7scdgQt",
        type: "function",
        function: { name: "image_generate", arguments: '{"prompt":"a blue robot crab waving"}' },
      },
    ]),
  },
  {
    id: 599,
    role: "tool",
    tool_name: "image_generate",
    tool_call_id: "toolu_011GqvyDcduViT23k7scdgQt",
    content: JSON.stringify({
      success: true,
      image: "/home/clawbox/.hermes/cache/images/clawai_20260824_212225_23c1c095.png",
      model: "gpt-image-1-mini",
      prompt: "a blue robot crab waving",
      aspect_ratio: "square",
      provider: "clawai",
    }),
  },
  {
    id: 600,
    role: "assistant",
    content:
      "Done! Your blue robot crab is waving at you from:\n\n"
      + "/home/clawbox/.hermes/cache/images/clawai_20260824_212225_23c1c095.png",
  },
];

describe("a turn that drew something", () => {
  it("reads the file out of the tool result, not out of the prose", () => {
    const turn = buildTurnFromRows(DREW_ROWS);
    expect(turn?.generatedImages).toEqual([
      "/home/clawbox/.hermes/cache/images/clawai_20260824_212225_23c1c095.png",
    ]);
    // The caption survives — the model's sentence is what the bubble says
    // above the picture.
    expect(turn?.text).toContain("waving at you");
    expect(turn?.toolCalls?.[0]?.name).toBe("image_generate");
  });

  it("ignores a result that reports failure, however it is shaped", () => {
    // A failed generation still writes a row. A backend that reported an error
    // and a path anyway would otherwise have that path rendered as a picture.
    const failed = DREW_ROWS.map((row) =>
      row.id === 599
        ? {
          ...row,
          content: JSON.stringify({
            success: false,
            image: "/home/clawbox/.hermes/cache/images/half.png",
            error: "quota",
          }),
        }
        : row,
    );
    expect(buildTurnFromRows(failed)?.generatedImages).toBeUndefined();
  });

  it("says nothing about pictures for a turn that made none", () => {
    // The field is absent rather than empty: the route spreads it into a
    // payload, and an empty array there would read as "we looked and there
    // were none" in a place that never looked.
    expect(buildTurnFromRows(HEY_ROWS)?.generatedImages).toBeUndefined();
  });

  it("does not choke on a tool result that is not JSON", () => {
    const noisy = DREW_ROWS.map((row) =>
      row.id === 599 ? { ...row, content: '{"image": not json at all' } : row,
    );
    expect(buildTurnFromRows(noisy)?.generatedImages).toBeUndefined();
    expect(buildTurnFromRows(noisy)?.text).toContain("waving at you");
  });

  it("lists one file once, however many rows replay it", () => {
    // Resuming a session replays rows; a picture drawn once must not appear
    // twice in the bubble.
    const doubled = [...DREW_ROWS, { ...DREW_ROWS[2], id: 601 }];
    expect(buildTurnFromRows(doubled)?.generatedImages).toHaveLength(1);
  });
});

/**
 * Who BILLED the turn — `session_model_usage`, the only surface on this box
 * that answers it per (session, model).
 *
 * The schema below is the table as `~/.hermes/state.db` declared it, including
 * its six-column primary key, which is the whole reason the picker has a rule:
 * one session can hold several rows for the same model id.
 *
 * Every case runs the real pair — snapshot the marks, change the table the way
 * a turn would, read again — because the whole rule is "which rows did THIS
 * turn write", and a fixture that skipped the snapshot would be asserting a
 * different function.
 */
describe("readHermesBillingProvider", () => {
  let home: string;
  let available = true;

  /** Bill `count` calls of `model` to `provider`, `seen` being its `last_seen`. */
  async function bill(
    session: string,
    model: string,
    provider: string,
    count: number,
    seen: number,
    task = "chat",
  ) {
    const specifier = "node:sqlite";
    const { DatabaseSync } = await import(specifier);
    const db = new DatabaseSync(path.join(home, "state.db"));
    db.prepare(
      "INSERT INTO session_model_usage (session_id, model, billing_provider, billing_mode, task,"
      + " api_call_count, first_seen, last_seen) VALUES (?,?,?,?,?,?,?,?)"
      + " ON CONFLICT(session_id, model, billing_provider, billing_base_url, billing_mode, task)"
      + " DO UPDATE SET api_call_count = excluded.api_call_count, last_seen = excluded.last_seen",
    ).run(session, model, provider, "subscription_included", task, count, 1, seen);
    db.close();
  }

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-billing-"));
    process.env.HERMES_HOME = home;
    try {
      const specifier = "node:sqlite";
      const { DatabaseSync } = await import(specifier);
      const db = new DatabaseSync(path.join(home, "state.db"));
      db.exec(`CREATE TABLE session_model_usage (
        session_id TEXT NOT NULL,
        model TEXT NOT NULL,
        billing_provider TEXT NOT NULL,
        billing_base_url TEXT NOT NULL DEFAULT '',
        billing_mode TEXT NOT NULL DEFAULT '',
        task TEXT NOT NULL DEFAULT '',
        api_call_count INTEGER NOT NULL DEFAULT 0,
        first_seen REAL,
        last_seen REAL,
        PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task)
      )`);
      db.close();
    } catch {
      available = false;
    }
  });

  afterEach(() => {
    delete process.env.HERMES_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("names the provider the turn just billed", async () => {
    const before = await readHermesUsageMarks("s1");
    if (!available) {
      // No SQLite: no baseline, so the bubble keeps its blank.
      expect(before).toBeNull();
      return;
    }
    await bill("s1", "gpt-5.6-sol", "openai-codex", 4, 20);
    expect(await readHermesBillingProvider("s1", "gpt-5.6-sol", before!)).toBe("openai-codex");
  });

  it("answers cleanly when one turn billed the same provider under two tasks", async () => {
    if (!available) return;
    const before = await readHermesUsageMarks("s1");
    await bill("s1", "gpt-5.6-sol", "openai-codex", 4, 20, "chat");
    await bill("s1", "gpt-5.6-sol", "openai-codex", 1, 21, "title");
    expect(await readHermesBillingProvider("s1", "gpt-5.6-sol", before!)).toBe("openai-codex");
  });

  it("does not let one model in a conversation answer for another", async () => {
    if (!available) return;
    const before = await readHermesUsageMarks("s1");
    await bill("s1", "gpt-5.6-sol", "openai-codex", 1, 20);
    await bill("s1", "claude-sonnet-5", "anthropic", 1, 40);
    expect(await readHermesBillingProvider("s1", "claude-sonnet-5", before!)).toBe("anthropic");
  });

  it("does not let an EARLIER turn's provider label this one", async () => {
    // The defect this bound exists for. Turn 1 bills glm-5 to zai. The box then
    // moves to a provider serving the same model id, and turn 2's row has not
    // landed when the label is decided. Without the baseline the old row answers
    // — confidently, wrongly, and into a durable transcript.
    if (!available) return;
    await bill("s1", "glm-5", "zai", 1, 20);
    const before = await readHermesUsageMarks("s1");
    expect(await readHermesBillingProvider("s1", "glm-5", before!)).toBe("");
  });

  it("notices a row this turn billed against AGAIN, which is not a new row", async () => {
    if (!available) return;
    await bill("s1", "glm-5", "zai", 1, 20);
    const before = await readHermesUsageMarks("s1");
    await bill("s1", "glm-5", "zai", 2, 30);
    expect(await readHermesBillingProvider("s1", "glm-5", before!)).toBe("zai");
  });

  it("says nothing when one turn billed the same model under two providers", async () => {
    if (!available) return;
    const before = await readHermesUsageMarks("s1");
    await bill("s1", "glm-5", "zai", 1, 20);
    await bill("s1", "glm-5", "openrouter", 1, 30);
    expect(await readHermesBillingProvider("s1", "glm-5", before!)).toBe("");
  });

  it("says nothing for a session, a model or a database that is not there", async () => {
    const empty = new Set<string>();
    await expect(readHermesBillingProvider("s1", "no-such-model", empty)).resolves.toBe("");
    await expect(readHermesBillingProvider("nope", "gpt-5.6-sol", empty)).resolves.toBe("");
    await expect(readHermesBillingProvider("", "gpt-5.6-sol", empty)).resolves.toBe("");
    await expect(readHermesBillingProvider("s1", "", empty)).resolves.toBe("");
    process.env.HERMES_HOME = path.join(home, "gone");
    await expect(readHermesBillingProvider("s1", "gpt-5.6-sol", empty)).resolves.toBe("");
    await expect(readHermesUsageMarks("s1")).resolves.toBeNull();
    await expect(readHermesUsageMarks("")).resolves.toBeNull();
  });

  it("ignores a row whose provider is blank rather than treating it as an answer", () => {
    const none = new Set<string>();
    expect(pickBillingProvider([{ billing_provider: "  " }, { billing_provider: "clawai" }], none))
      .toBe("clawai");
    expect(pickBillingProvider([{ billing_provider: null }], none)).toBe("");
    expect(pickBillingProvider([], none)).toBe("");
  });
});

describe("hermesSessionStored", () => {
  it("is false with no store yet and for a session it does not hold, true for one it does, null when it cannot be read", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-stored-"));
    const stored = (id: string) => withHermesStateHome(home, () => hermesSessionStored(id));
    try {
      expect(await stored("20261221_100000_abcdef")).toBe(false);
      const specifier = "node:sqlite";
      const { DatabaseSync } = await import(specifier);
      const db = new DatabaseSync(path.join(home, "state.db"));
      db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT); INSERT INTO sessions VALUES ('20261221_100000_abcdef', 'clawbox-chat')");
      expect(await stored("20261221_100000_abcdef")).toBe(true);
      expect(await stored("20261220_090000_0dd0dd")).toBe(false);
      db.exec("DROP TABLE sessions");
      db.close();
      expect(await stored("20261221_100000_abcdef")).toBeNull();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
