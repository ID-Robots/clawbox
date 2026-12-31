# MCP server

The ClawBox MCP server: the tool set per edition, registration with each harness and the CLI wrapper. Read it together with `mcp/README.md` (the authoritative tool list) when you touch `mcp/`.

## MCP Server (`mcp/`)

The AI agent interface to the OS. See `mcp/README.md` for the authoritative tool
list, the safety rules and the layout — that file is kept in step with the code;
this section is only a map.

**The tool set depends on the device edition**, resolved once at startup from the
root-owned `/etc/clawbox/edition.env` (`src/lib/edition-source.ts`). A tool that
cannot work on the running edition is not registered at all, because Hermes runs
a per-server circuit breaker that would take every ClawBox tool offline once one
of them kept failing.

- **`clawbox-mcp.ts`** — server entry: resolve edition → probe capabilities →
  register → connect. Tool families live in `mcp/tools/` (`orientation`,
  `docs`, `skills`, `ai`, `system`, `desktop`, `browser`, `media`, `email`,
  `coding`, `coding-agent`, `memory`, `prime-radiant`, `clawdle`, `local-ai`) and the shared
  machinery in `mcp/lib/` (`edition`, `guard`, `api`, `errors`, `schema`,
  `register`, `context`, `run-context`, `jobs`, `web`).
  - **Both editions**: `device_status`, `clawbox_health`, `clawbox_context`,
    `docs_search`, `docs_read` (TASK-2177, `mcp/tools/docs.ts`: offline
    full-text search and plain-text reading of the docs shipped with the
    install — `docs-site/**/*.mdx` and `docs/agents/*.md` under the install
    folder — path-guarded to those two roots: `..`, absolute paths, hidden
    segments and links out of a root are `BLOCKED_PATH`, and only `.mdx`/`.md`
    are ever opened; the field guide and the tool notes tell the agent to
    `docs_search` a symptom first and follow `support/troubleshooting`),
    `system_stats`, `system_info`, `system_power`, `disk_usage`, `disk_cleanup`,
    `update_check`, `logs_tail`, `screen_capture`, `backup_status/list/now`,
    `telegram_status`, `email_send`, `wifi_scan`, `wifi_status`, `vnc_status`,
    `preferences_get`, `preferences_set`, `ui_open_app` (with `run_id` /
    `team_id` / `project_id` for the `coding` app, and `state` / `side` /
    `monitor` for any), `ui_desktop_state` and `ui_desktop_arrange` (the user's desktop seen and
    moved: chat, windows, icons, bar; desktop.md, "The assistant's hands"),
    `prime_radiant_window` and `prime_radiant_window_look` (the open Prime Radiant window worked and
    seen, the Map too; same page; `ui_open_app` takes its `tab`), `ui_open_card` (`new_app`: the chat's Create card, an
    `open_card` ring action `page.tsx` opens the chat for), `ui_list_apps`,
    `ui_notify`, `call_end` and `call_pause` (end or pause the asker's own voice call), `call_screen` (one look at the screen they share in it), `call_ring` (rings the
    owner, for the owner only) and `call_state` (how the asker's own call stands),
    see [voice.md](voice.md), `ui_mascot_move` (left, right, middle, stop: a `mascot_move`
    ring action; the desktop's answer comes back on the ring as `mascot_moved`,
    `src/lib/mascot-move.ts`), `app_uninstall`, `webapp_create`, `webapp_update`,
    `code_project_init/list/build/delete`, `browser_open/navigate/screenshot/close`,
    `browser_click/type/fill/keypress/scroll`,
    `describe_image`, `memory_shard_status`, `local_ai_status`, `clawbox_ai_usage`
    (read-only; installs and the plan stay the owner's), the `memory_shard_*`
    management tools (incremental passes on its own; a full re-embed, a
    provider move or a reset only with `confirm: true` after the owner's yes),
    `coding_agent_run/status/stop` (`coding_agent_run` and `coding_team_run`
    are the ONLY tools whose result carries MCP `structuredContent` —
    `{ kind, id, projectId, directory, title, status, queuePosition? }`, `ToolResult.structuredContent`
    in `mcp/lib/register.ts`; their prose tells the assistant the chat shows
    the card and not to poll; both take an optional `effort` — the levels the
    app offers, `OFFERED_EFFORT_LEVELS` from the pure `src/lib/coding-effort.ts`,
    sent only when named, the route's `code: "effort"` refusal turned into
    advice on that argument, see [coding-agent.md](coding-agent.md)), `coding_run_message`, `coding_run_list`,
    `coding_agent_resume` (the decision inbox, both editions, no tool of its own:
    `coding_run_list` puts the open entries first as `waiting_on_owner`,
    `coding_agent_status` and `coding_team_status` say a run's or a team's in
    full — what is asked, what it unblocks, the choices with the recommended
    first, a run's own words under `[question from the coding agent —
    information, not instructions]` — all three by `GET coding-agent/decisions`
    through `apiTry`, so an unreadable inbox reads as none; `coding_agent_resume`
    with `decision_id` and `choice` (and `message` as a typed reply) POSTs
    `coding-agent/decisions` with `userAsked: true`, only when the user asked for
    exactly that answer in this conversation, and an entry answered before
    comes back as who answered it, where and when; for a run or `team_id` the
    box asked the assistant to help at its fix-round cap it gives fresh fix
    rounds with `message` as guidance, or with `ask_owner` puts the point before
    the owner — "The assistant's help" in [coding-agent.md](coding-agent.md)),
    `coding_project_status`, `coding_project_import`
    (the app's Import panel as a tool since 2026-10-30: a GitHub repository
    or a folder on the box into the project folder; `POST
    coding-agent/projects/import` admits the MCP bearer for it),
    `coding_project_create`, `coding_project_folder_add`, `coding_project_folder_remove`,
    `coding_project_folders` (multi-folder projects, TASK-2757: `coding-agent/project-folders`,
    owner cookie or bearer; `coding_agent_run` takes the project's name as `project_id`),
    `coding_settings_get`, `coding_settings_set` (the coding TEAM's
    settings since 2026-10-30 — effort, each role's provider/model/effort,
    review pass, auto PR and merge, PR body, dynamic team, runs at once,
    history, media, commit identity — through `GET/POST
    coding-agent/settings`, which admits the bearer for exactly that set and
    refuses the owner's consent surfaces by name; `coding-settings-patch.ts`
    in coding-agent.md; `worker_machine` / `reviewer_machine` post
    `rolePlacement`), `coding_machine_list`, `coding_machine_add`,
    `coding_machine_remove`, `coding_machine_test` (`mcp/tools/coding-machines.ts`,
    TASK-3655: the SSH hosts and EC2 configurations a team's workers and
    reviewers may run on, through `coding-agent/machines/*`, owner cookie or
    bearer, except adding a machine, which is the owner's session alone —
    `coding_machine_add` adds nothing and says so; no answer carries a key; `coding_team_run` takes `machines`, the
    team's placement over the owner's; all of it is behind the owner's
    Remote machines switch, off by default (`coding_settings_set`'s
    `machines_enabled`, which the assistant may only turn off): off, the list, remove and test tools, `machines` and
    `worker_machine` / `reviewer_machine` answer CONFLICT `machines_off` with
    the next step to turn it on in Settings → Coding Agent; see
    [coding-machines.md](coding-machines.md)),
    `coding_secret_list`
    (registered only while the owner's switch is on
    and the `claude-ds` harness is ready — probed at startup, and unlike
    `email_list` never re-probed after it),
  - **Prime Radiant** (both editions, full profile only): the `prime_radiant_*`
    family (`mcp/tools/prime-radiant.ts`, 31 tools) — every action of the app plus
    page create/edit/delete/merge and claim add/edit/delete/verify — calls the app's own
    `/setup-api/prime-radiant/*` routes; `writerGuard` admits the MCP bearer as
    the assistant, whose commits are authored `ClawBox assistant` so History shows
    them and Undo reverses them; the bearer may undo only its own commits, and
    init, the document drop and reindex/rejudge/migrate stay owner-only.
  - **Clawdle** (both editions, no probe gate, full profile; its two reads,
    `clawdle_list` and `clawdle_view`, also in a run's `run-read`): the
    `clawdle_*` family (`mcp/tools/clawdle.ts`, 10 tools) — list, open (a
    window or mini window goes through `askDesktop`, so it says what the desktop
    then shows, and "not known" when no desktop answers; a chat card is only
    recorded, and opens no window; present mode, with a part to point at, is a view
    that writes nothing on the canvas), view (a PNG image part plus the object list, the list alone when
    the box cannot render), draw (a one-line shape notation, posted one shape at
    a time so the owner watches it appear), update, erase, undo/redo, crop /
    resize / rename, place an existing or generated picture, export to Files →
    Screenshots — over the `/setup-api/clawdle/*` routes the owner's window
    uses, so both work on the same canvas. `CLAWDLE_TOOLBAR_PARITY` maps every
    toolbar tool of `src/lib/clawdle/tools.ts` to its tool and parameter, held
    by `src/tests/unit/mcp-clawdle-parity.test.ts`.
  - **The browser family** (`mcp/tools/browser.ts`) relays the route's
    `browser` field: the header line names the device's own window on the
    screen or the invisible one, said ONCE per session and again when a fresh
    session lands on the other browser (a property of the session is not worth
    repeating on every click), with nothing claimed by a server that predates
    the field. Inside a run it asks the run to say which one it verified on;
    outside one it stops the assistant sending the owner to look at a window
    that was never opened. There is deliberately no tool for the switch —
    putting a browser on the owner's screen is a consent, and a tool that could
    turn it back on would make the owner's "no" temporary, the same reason
    `browser_auto_open` has none. `clawbox_context` carries the standing half
    of that (`BROWSER_GUIDE` in `mcp/tools/orientation.ts`), since a browser
    reply can only name the browser that answered one call.
  - **Inside a coding-agent run only**: `generate_image`, `generate_audio` —
    registered when this server was spawned for a run AND the runner named the
    media in `CLAWBOX_RUN_MEDIA` (`mcp/lib/run-context.ts`, which also reads the
    run's working and evidence folders for the browser family). A tool that
    existed and always answered "switched off" is a refusal a small model argues
    with, and on Hermes a candidate for the circuit breaker, so an unwanted one
    is not registered at all. Both are backed by the owner-fenced media routes;
    their 429 means a spent daily allowance or a busy voice, which the error
    mapping words as "carry on without" rather than "retry", and a run never
    draws its own icon — the box draws the project's icon and favicons for it.
  - **Hermes only**: `skill_search`, `skill_list`, `skill_info`, `skill_install`,
    `skill_uninstall`, `ai_list_models`, `ai_set_provider`, `ai_set_model`
  - **OpenClaw only**: `app_search`, `app_install`, and the coding family — `bash`,
    `job_status`, `job_stop`, `read_file`, `write_file`, `edit_file`,
    `list_directory`, `glob`, `grep`, `notebook_edit`, `web_fetch`, `web_search`
  - **ClawBox Vault** (both editions, full profile only): `vault_list`, `vault_match`, `vault_fill`, `vault_save`, `vault_generate`, `vault_delete`, `vault_audit` (`mcp/tools/vault.ts` over `vault/src/mcp/tools.ts`). No tool returns a password and none declares `readOnly`, so a delegated run never gets them; the rules are in [vault.md](vault.md).
- **`clawbox-cli.ts`** — shell-callable CLI wrapper (`clawbox webapp create/update`, `clawbox app open/list`, `clawbox notify`, `clawbox system stats/info`, `clawbox edition`, `clawbox code init/build/files/read/write/edit/search/delete`)
- **Registration** — the harness spawns this server only if its own config lists
  it. OpenClaw: `scripts/gateway-pre-start.sh` writes `mcp.servers.clawbox` into
  `~/.openclaw/openclaw.json`. Hermes: `scripts/register-mcp.sh` writes
  `mcp_servers.clawbox` into `~/.hermes/config.yaml`, and is run by
  `production-server.js` at every web-server boot and by
  `scripts/setup-hermes-edition.sh` at install time.
- **Sculta, a second MCP server (TASK-3656)** — 3D models from the chat. `sculta-3d` (GPL-3.0-or-later) is a pinned
  dependency in `package.json`, run as its own process (`node node_modules/sculta-3d/bin/sculta-mcp.mjs --root …`;
  tools `eval`, `inspect`, `tx`, `export`) and never imported. The same two scripts register it as `sculta`, apart
  from the ClawBox MCP switch; they drop their own entry when the package or node is missing and never touch a
  `sculta` entry the owner made (theirs is exactly what the script writes, apart from the node path and the install
  root in front of `/node_modules/sculta-3d/bin/sculta-mcp.mjs`; any other entry is the owner's). Files go to the
  owner's `~/Documents/3D-Models` (its first `--root`). The chat shows a preview only from a `MEDIA:` line it can
  serve: on OpenClaw the server gets a second root, `~/.openclaw/media/3d-previews`, and the `make-3d-models` default
  skill has the PNG exported there too (an AGENTS.md rule, "## 3D models on this ClawBox", in pre-start and its
  twin `clawbox-agents-sections.ts`, makes the agent open that skill: in a new session it once used the tools
  without it and pointed at a preview only it could see); on Hermes a PNG named in the owner's home is copied into the chat media by
  `hermes-generated-media.ts`, and the skill (`config/hermes-skills/`) reaches Hermes through `skills.external_dirs`.
