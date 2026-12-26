/**
 * The two routes the setup wizard added.
 *
 * POST /setup-api/coding-agent/reset — puts every setting back and returns the
 * owner to the wizard. Owner-only for the same reason as `enable`: middleware
 * admits the MCP bearer on every /setup-api path, and the wizard it reopens is
 * the consent screen for a delegated shell.
 *
 * GET /setup-api/coding-agent/browse — the folder picker. It is a directory
 * lister the owner's browser calls, so the properties pinned here are the ones
 * that keep it from becoming a second, weaker way to walk the disk: it never
 * leaves the browse root, it never lists a file, and a protected secret store
 * is answered exactly like a folder that is not there.
 *
 * POST /setup-api/coding-agent/browse — the picker's "Create folder" field. It
 * takes a NAME and puts it inside a directory the same containment rule
 * cleared, so what is pinned is that the name can never be a path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createSessionCookie } from "@/lib/auth";
import { saveEnv } from "@/tests/helpers/env";

const SESSION_SECRET = "b".repeat(64);

let base: string;
let restore: () => void;

function ownerCookie(): string {
  return `clawbox_session=${createSessionCookie(3600, SESSION_SECRET, 0)}`;
}

beforeEach(() => {
  restore = saveEnv("SESSION_SECRET", "HOME", "FILES_ROOT", "CLAWBOX_ROOT");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-browse-"));
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.HOME = base;
  process.env.FILES_ROOT = base;
  vi.resetModules();
});

afterEach(() => {
  restore();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("GET /setup-api/coding-agent/browse", () => {
  const browse = async (dir?: string, cookie: string | null = ownerCookie()) => {
    const { GET } = await import("@/app/setup-api/coding-agent/browse/route");
    const url = `http://localhost/setup-api/coding-agent/browse${dir === undefined ? "" : `?dir=${encodeURIComponent(dir)}`}`;
    const { NextRequest } = await import("next/server");
    return GET(new NextRequest(url, { headers: cookie ? { cookie } : {} }));
  };

  it("refuses without an owner session — the agent holds the bearer", async () => {
    const res = await browse(undefined, null);
    expect(res.status).toBe(403);
    expect((await res.json()).kind).toBe("owner_only");
  });

  it("lists folders only, never files", async () => {
    fs.mkdirSync(path.join(base, "Projects"));
    fs.writeFileSync(path.join(base, "notes.txt"), "hi");
    const body = await (await browse()).json();
    expect(body.entries.map((e: { name: string }) => e.name)).toEqual(["Projects"]);
  });

  it("answers absolute paths — what the caller posts back as the folder", async () => {
    fs.mkdirSync(path.join(base, "Projects"));
    const body = await (await browse()).json();
    expect(body.entries[0].path).toBe(path.join(fs.realpathSync(base), "Projects"));
    expect(path.isAbsolute(body.entries[0].path)).toBe(true);
  });

  it("has no parent at the root, and one below it", async () => {
    fs.mkdirSync(path.join(base, "Projects"));
    expect((await (await browse()).json()).parent).toBeNull();
    const child = await (await browse("Projects")).json();
    expect(child.parent).toBe(fs.realpathSync(base));
  });

  it("skips hidden folders — .ssh and .openclaw are not project folders", async () => {
    fs.mkdirSync(path.join(base, ".ssh"));
    fs.mkdirSync(path.join(base, "Projects"));
    const body = await (await browse()).json();
    expect(body.entries.map((e: { name: string }) => e.name)).toEqual(["Projects"]);
  });

  it("takes the absolute path the picker hands back", async () => {
    // The listing answers absolute paths and the picker posts one straight
    // back, so reading it as root-relative would look for
    // <root>/home/clawbox/Projects and 404 the folder the owner just tapped.
    fs.mkdirSync(path.join(base, "Projects", "site"), { recursive: true });
    const root = fs.realpathSync(base);
    const body = await (await browse(path.join(root, "Projects"))).json();
    expect(body.path).toBe(path.join(root, "Projects"));
    expect(body.entries.map((e: { name: string }) => e.name)).toEqual(["site"]);
  });

  it("refuses an absolute path outside the root", async () => {
    const res = await browse("/etc");
    expect(res.status).toBe(404);
  });

  it("refuses a symlink inside the root that leads out of it", async () => {
    // The lexical check cannot see this one: the name is inside the tree and
    // only the resolved target is not.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "coding-outside-"));
    try {
      fs.symlinkSync(outside, path.join(base, "escape"));
      expect((await browse("escape")).status).toBe(404);
      // ...and it is not offered in the listing either, since a symlink is not
      // a directory to readdir's withFileTypes.
      const body = await (await browse()).json();
      expect(body.entries.map((e: { name: string }) => e.name)).not.toContain("escape");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("cannot be walked out of the root", async () => {
    for (const escape of ["../../etc", "/etc", "Projects/../../../etc"]) {
      const res = await browse(escape);
      expect(res.status, escape).toBe(404);
    }
  });

  it("answers 404, not 500, for a folder that is not there", async () => {
    expect((await browse("nope")).status).toBe(404);
  });

  it("reports truncation from the folders it shows, not from every dirent", async () => {
    // A home directory with hundreds of files and a handful of folders omits
    // nothing from the picker, so it must not warn about folders it never cut.
    fs.mkdirSync(path.join(base, "Projects"));
    for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(base, `file-${i}.txt`), "");
    const body = await (await browse()).json();
    expect(body.entries.map((e: { name: string }) => e.name)).toEqual(["Projects"]);
    expect(body.truncated).toBe(false);
  });
});

describe("POST /setup-api/coding-agent/browse", () => {
  const mkdir = async (body: unknown, cookie: string | null = ownerCookie()) => {
    const { POST } = await import("@/app/setup-api/coding-agent/browse/route");
    const { NextRequest } = await import("next/server");
    return POST(
      new NextRequest("http://localhost/setup-api/coding-agent/browse", {
        method: "POST",
        headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
  };

  it("refuses without an owner session — the agent holds the bearer", async () => {
    const res = await mkdir({ dir: fs.realpathSync(base), name: "site" }, null);
    expect(res.status).toBe(403);
    expect((await res.json()).kind).toBe("owner_only");
    expect(fs.existsSync(path.join(base, "site"))).toBe(false);
  });

  it("refuses a name that is a path, hidden, or a dot name", async () => {
    const dir = fs.realpathSync(base);
    for (const name of ["../escape", "a/b", ".hidden", "..", ".", "", "a\\b"]) {
      const res = await mkdir({ dir, name });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect((await res.json()).kind, JSON.stringify(name)).toBe("invalid");
    }
    expect(fs.readdirSync(base)).toEqual([]);
  });

  it("refuses a parent outside the root even with a good name", async () => {
    expect((await mkdir({ dir: "/etc", name: "ok" })).status).toBe(404);
    expect((await mkdir({ dir: "../../etc", name: "ok" })).status).toBe(404);
  });

  it("creates the folder, answers its absolute path and the fresh listing", async () => {
    const dir = fs.realpathSync(base);
    const res = await mkdir({ dir, name: "site" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(path.join(dir, "site"));
    expect(path.isAbsolute(body.created)).toBe(true);
    expect(fs.statSync(path.join(dir, "site")).isDirectory()).toBe(true);
    // The picker redraws from this answer, so the new folder must be in it.
    expect(body.entries.map((e: { name: string }) => e.name)).toEqual(["site"]);
  });

  it("refuses the same name twice — a silent success would lie", async () => {
    const dir = fs.realpathSync(base);
    expect((await mkdir({ dir, name: "site" })).status).toBe(200);
    const again = await mkdir({ dir, name: "site" });
    expect(again.status).toBe(409);
    expect((await again.json()).kind).toBe("exists");
  });
});

describe("POST /setup-api/coding-agent/reset", () => {
  it("refuses the MCP bearer and a bare request alike", async () => {
    const { POST } = await import("@/app/setup-api/coding-agent/reset/route");
    const res = await POST(new Request("http://localhost/setup-api/coding-agent/reset", { method: "POST" }));
    expect(res.status).toBe(403);
    expect((await res.json()).kind).toBe("owner_only");
  });

  it("clears the finished run history too — start over means start over", async () => {
    // A reset that left last week's runs listed under a freshly-configured
    // agent was not starting over: the owner finished the wizard and was met
    // by the run they had just reset away.
    const lib = await import("@/lib/coding-agent");
    const src = fs.readFileSync(path.join(process.cwd(), "src/lib/coding-agent.ts"), "utf8");
    const body = src.slice(src.indexOf("export async function resetCodingAgentSetup"));
    expect(body.slice(0, body.indexOf("\n}"))).toContain("clearFinishedRuns()");
    // Held runs (live, paused, drafted) are NOT history and must survive —
    // that is clearFinishedRuns' own rule, which reset borrows rather than
    // reimplements.
    expect(typeof lib.clearFinishedRuns).toBe("function");
  });

  it("clears every setting key, the switch included", async () => {
    const { CODING_AGENT_RESET_KEYS } = await import("@/lib/coding-agent");
    // The list is what reset actually writes; a setting added later without a
    // line here would survive a reset and quietly outlive the wizard.
    expect([...CODING_AGENT_RESET_KEYS]).toEqual([
      "coding_agent_default_directory",
      "coding_agent_effort",
      "coding_agent_max_turns",
      "coding_agent_review_pass",
      // The acceptance checks' switch and size: settings, back to on and 3.
      "coding_agent_acceptance_checks",
      "coding_agent_acceptance_min_files",
      // The skills switched on for runs (TASK-3465): back to none.
      "coding_agent_skills",
      // The auto-PR switch is standing consent for the box to push and merge
      // the agent's work, so "start over" must take it back too.
      "coding_agent_auto_pr",
      // How much of the task that pull request carries (TASK-1366): a setting,
      // so "start over" puts it back to the summary.
      "coding_agent_pr_body_includes_task",
      // The review loop's budget, and — the one that matters — the standing
      // consent for the box to MERGE what its own rounds cleared. A reset that
      // left that behind would hand a freshly-configured agent the right to
      // merge on the strength of a decision the owner has just wiped.
      "coding_agent_review_rounds",
      "coding_agent_review_rounds_by_project",
      "coding_agent_review_bots",
      "coding_agent_auto_merge",
      // How many runs at once. The one setting here with a MEMORY cost: a box
      // left on four would carry four `claude -p` processes past a "start
      // over" that has just presented a freshly configured agent.
      "coding_agent_max_parallel_runs",
      // What the box keeps of finished runs (TASK-1178). Back to standard, so
      // a reset box trims its history the way every box did before the
      // setting — and the reset itself hands Claude Code back its transcript
      // period.
      "coding_agent_history_retention",
      // The two media switches are ON when absent, so clearing them is what
      // puts a reset box back to "yes, draw and speak for my projects".
      "coding_agent_generate_images",
      "coding_agent_generate_audio",
      // Same rule for the browser switch: absent means "verify on my screen",
      // and a reset that left an explicit false behind would send the owner
      // through the wizard's browser step and then ignore what they chose.
      "coding_agent_real_browser",
      // The team lead's switch is OFF when absent, so clearing it takes back
      // the owner's leave for a running team's plan to change under it.
      "coding_team_dynamic",
      // Teams at once and per project: back to one team, one per project.
      "coding_teams_at_once",
      "coding_teams_per_project",
      // The owner's standing permission rules are consent too: each one is a
      // folder every later run may open, so "start over" takes them all back
      // rather than leaving a run started after the wizard with permissions
      // granted before it.
      "coding_agent_allow_rules",
      // WHO the box signs the owner's commits as. A setting they chose — the
      // name and address a project's history carries when the folder has no
      // git identity of its own — so "start over" puts it back to the
      // project's own config and the placeholder underneath it.
      "coding_agent_git_name",
      "coding_agent_git_email",
      // Remote machines (TASK-3655): the switch and where the roles run are
      // settings — off and back on the box after "start over". The machines
      // the owner added, and their keys, are not settings and stay.
      "coding_agent_machines_enabled",
      "coding_agent_role_placement",
      // The CONSENT for handing a run the owner's stored secrets, and the same
      // reasoning: a run started after the wizard must not be given
      // credentials on the strength of a yes the owner has just wiped. The
      // SECRETS themselves are deliberately not cleared, for the reason the
      // Anthropic key below is not — they are things the owner pasted.
      "coding_agent_inject_secrets",
      // WHICH ACCOUNT PAYS is a setting, not a credential: "start over" puts
      // it back to the box's own plan. Left behind, an `anthropic` default
      // made the wizard the reset reopened report the agent as not ready —
      // with an Anthropic sentence, over a perfectly connected ClawBox AI
      // plan. The KEY itself is deliberately absent from this list, and the
      // assertion below is what keeps it that way.
      "coding_agent_provider",
      "coding_agent_setup_complete",
      "coding_agent_enabled",
    ]);
    // A reset of the coding agent's SETTINGS is not a reason to throw away a
    // credential the owner pasted, so the Anthropic key survives it.
    expect([...CODING_AGENT_RESET_KEYS]).not.toContain("anthropic_api_key");
  });
});
