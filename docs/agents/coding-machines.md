# Coding Agent: Machines

Where a coding team's workers and reviewers may run besides the box (an SSH host the owner already has, or an AWS EC2 instance the box starts on demand), how a remote run goes, what keeps it safe and what the cloud budget caps (TASK-3655) — Read it before you change `src/lib/coding-machines*.ts`, `src/app/setup-api/coding-agent/machines/`, `mcp/tools/coding-machines.ts`, the `rolePlacement` setting or the remote path of a team run in `coding-team.ts` / `coding-agent.ts`.

## The modules

| File | What it holds |
|---|---|
| `src/lib/coding-machines-shape.ts` | PURE. The `Machine` shape (`ssh` / `ec2`), the field checks, the host-key line parser, `MAX_MACHINES` (10), `EC2_DEFAULTS` (30 GB, 20 idle minutes, 8 h lifetime), `MIN_FREE_DISK_MB` (2,048), the test failure words. Imported by client components and the MCP server. |
| `src/lib/coding-machines.ts` | The store (`DATA_DIR/coding-machines.json`, 0600, tmp + rename), the secrets, `probeSshHost` / `addSshMachine` / `addEc2Machine` / `removeMachine`, the machine test, `sshCommand` (the ONE way anything reaches a machine) and the one-holder rule (`acquireMachine` / `releaseMachine`). |
| `src/lib/coding-machines-ec2.ts` | The AWS side: launch, warm reuse, idle stop, lifetime, the sweep, the dry-run test. The SDK (`@aws-sdk/client-ec2`) is loaded by a dynamic import in `coding-machines-ec2-sdk.js` only when an EC2 machine is used. |
| `src/lib/coding-machines-budget.ts` | The monthly cloud budget: cap, price table, ledger (`DATA_DIR/coding-machines-ledger.json`), status, the 80% notice. |
| `src/lib/coding-machines-placement.ts` | PURE. Where a worker or reviewer goes: `placeRun`, the setting's patch, the `coding_team_run` override parser, the placement notes. |
| `src/lib/coding-machines-remote.ts` | Remote execution: send the checkout, the run's env block, the remote scripts, bring the commits back, wipe. |
| `src/lib/coding-machines-route.ts` | What the Machines routes share: `admitMachines` (owner cookie or MCP bearer, same origin), body reading, refusals. |

Routes (`src/app/setup-api/coding-agent/machines/`): `GET` the list and the budget, `POST` add, `DELETE ?id=` remove; `POST probe` reads an SSH host's key; `POST test`; `GET`/`POST budget` (cap and prices). The placement setting is `rolePlacement` on `POST coding-agent/settings` (config key `coding_agent_role_placement`); the owner's switch over all of it is `machinesEnabled` (see "Off by default"). The UI is the "Remote machines" card in Settings → Coding Agent (`CodingAgentMachinesCard.tsx`, rendered inline in `CodingAgentSettingsPanel.tsx`), the per-role "Runs on" selects in the same panel, and the team page (`CodingTeamPage.tsx`: where each run went, and the budget when a run of the team has a placement — a machine or a note — and the box has an EC2 machine; the chart names the machine under the model). MCP: `coding_machine_list/add/remove/test`, `coding_settings_set`'s `worker_machine` / `reviewer_machine`, `coding_team_run`'s `machines` (see `mcp/README.md`).

## Machine kinds

- **ssh** — a host the owner already has: `name`, `host`, `port` (22), `user`, a private key (no passphrase, at most 8,000 characters) and the pinned host key. Costs nothing; no ledger entry.
- **ec2** — instances started when a task needs one: `region`, 1–8 `instanceTypes` (tried in order at launch), `ami` or `launchTemplate`, optional `subnetId` / `securityGroupId`, `volumeGb` (8–2,000, default 30), `idleMinutes` (5–1,440, default 20), `ttlHours` (1–72, default 8), `user` (default `ubuntu`: the image's cloud-init default user — `ubuntu`, `ec2-user`, … — the only user the login key is installed for) and the owner's long-term AWS access key pair (`AKIA…`; a temporary `ASIA…` key is refused, as it needs a session token a machine does not keep). The image must already carry cloud-init, git, node and Claude Code (`claude` on the PATH or in `~/.local/bin`): the EC2 test is a dry run and never logs in, so nothing installs Claude Code on an instance, and a run on one without it is a lost machine (below).

A name is 1–32 lowercase letters, digits and dashes, unique, never `local`, `auto` or anything that reads as a machine id (`m-` + 8). Placement names machines; the store keys them by id.

## Adding a machine

SSH is two steps, on purpose. `POST probe` (`coding_machine_add` without `host_key`, the card's Read key) runs `ssh-keyscan` and answers the key type and its `SHA256:` fingerprint, saving nothing. The owner compares it with the machine's own (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` there). Only the second call, carrying that fingerprint, saves: `addSshMachine` reads the key again and saves only a key the host still presents whose fingerprint is the one shown; a different one is 409 `host_key_mismatch`. The key is pinned for good: a test never rewrites it, and a changed key later fails every connection as `host_key_changed`.

EC2 is one step: the fields and the AWS keys; nothing is started.

## Testing a machine

`POST test` / `coding_machine_test` / the card's Test.

- **ssh**: a login shell (`bash -lc`) reports free space in the user's home, `git`, `node` and `claude` versions. Claude Code missing → the box installs it the way `install.sh` does (Anthropic's native installer as the login user, fetched to a file and checked to be a script) and checks again. Fails as `missing_tools` (no git or node), `install_failed`, `low_disk` (< 2,048 MiB), `failed` (free space could not be measured), `auth`, `unreachable`, `timeout`, `host_key_changed` or `no_key`.
- **ec2**: starts nothing. A DryRun `DescribeInstances` filtered on the box's tag (the keys work), every instance type checked for a price, and a DryRun `RunInstances` per priced type (the AMI or template, subnet and security group resolve). It passes when one type passes.

The result is stored as `lastTest` (what was found, never what a remote program printed beyond a version line). `healthy` is the last test's `ok`; a never-tested machine is not healthy and `auto` never picks it.

## Placement

A team's **worker** and **reviewer** runs each have a placement: `local` (this box), `auto` (a free healthy machine) or a machine's name. The planner, the lead and the final review always run on the box; they read the project folder itself.

Order, strongest first (`wantedPlacement`): the planner's **pin** on a task (`TeamTask.machine`; the planner is told to give `local` or a machine's name only where the goal asks for it; a pin holds for that task's worker AND reviewer) > the team's **override** (`coding_team_run` `machines`: `local`, `auto` or a name for both roles, or `worker=<…>,reviewer=<…>`; kept as `TeamBoard.placement`) > the owner's **role setting** (`coding_agent_role_placement`, default `local` for both) > `local`.

`placeRun` decides once, just before the run starts, and never waits:

- `local` → the box, and nothing else is read (`wantsLocal` in `placeTeamRun`): the start is the one every run had before machines.
- `auto` → the first healthy, free machine, SSH hosts before EC2 (an SSH host costs nothing), the store's order within a kind, one task per machine; else the box with `no_free_machine`.
- a name → that machine, else the box with `machine_missing`, `machine_unhealthy`, `machine_busy` or `budget_capped`.

After the decision the remote runner may still put the run on the box: `not_remote_capable` (a role whose provider cannot travel — only ClawBox AI with the box's token and Anthropic API key / OAuth accounts can; OpenAI/Codex runs stay — a team working in place with no worktree of its own, or a team given files: they are on the box only), `budget_capped` (the EC2 acquire refused) or `machine_lost`. The decision is recorded on the run (`CodingRun.machine`, `{id, name}`) and on the cast list (`TeamRunRef.machine` or `TeamRunRef.placementNote`); `coding_team_status` and the team page say "on <name>" or "on this box: <why>". A fallback never fails a task and never waits for a machine.

## A remote run, step by step

1. **Worktree.** The local worktree and branch are made as for any worker: the team's merge and the runner's own checks read it, and the work lands there.
2. **Acquire.** `acquireMachine` takes the machine for one holder (the workspace). EC2: a warm instance of the machine is reused (running first, then stopped and started again) unless it is within `min(1 h, ttl/2)` of its lifetime (that one is terminated), else a new one is launched, tagged in the `RunInstances` call (see Security), and the box waits for `running` and for ssh to answer with the pinned key (5 + 5 minutes). One that does not come up is terminated.
3. **Bundle out.** `git bundle` of the worktree's branch goes over SSH's stdin and is cloned into `~/clawbox-work/<name>/repo` on the machine (`<name>` built from the team id and the checkout, rebuilt from an alphabet and checked again by the remote script); the origin remote is removed and `.clawbox/` and the generated-artifact patterns are excluded.
4. **Credentials by env only.** The run's process on the box is `ssh … sh -c RUN_SCRIPT … claude <args>`. The first lines on its stdin are `NAME=value` lines (`remoteRunEnv`: `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, or for ClawBox AI the proxy base and `ANTHROPIC_AUTH_TOKEN`; the model slots; the effort; the commit identity and the owner's injected secrets), read and exported by a fixed bootstrap, which then `exec`s `claude`; Claude Code reads the rest of stdin, the task. Never in argv, never on the remote disk; every value is registered for redaction before the child exists. An inherited credential on the machine is unset first.
5. **Progress streamed back.** ssh carries the run's own stdout, so the log tail, the progress feed, the idle watchdog and the exit handling are the local run's. The argv drops what names a box path (`--mcp-config`, `--settings`, `--add-dir`) and the brief gains `REMOTE_RUN_BRIEF`.
6. **Commits back.** After the exit (`closeCheckout`) the box ends what is left of the run there (only the PID its bootstrap saved, and only when it still works in that workspace), commits leftovers as the box's commit identity, bundles `base..HEAD` back over stdout, fetches it into the LOCAL branch and fast-forwards the worktree. The team's merge follows unchanged. A worker's note on the board says how many commits came back.
7. **Workspace wiped.** Whatever became of the run, `rm -rf ~/clawbox-work/<name>` — except for a worker whose work could not all be brought back (step 6 failed): its workspace is KEPT on the machine, so commits that live only there are not lost, and the box logs that it kept it. The machine is released either way. EC2: the instance starts its idle clock (or stops at once while the budget is capped).
8. **Retry on a drop.** A run whose machine was LOST (ssh's own exit 255, the bootstrap finding no workspace or no Claude Code, a connection that could not be prepared, or a run the box itself ended there to move it to another Anthropic account — never started a second time in that workspace) is not a failed task: the task is offered again, avoiding the machines it lost, and after `MAX_MACHINE_LOSSES` (2) it runs on the box with `machine_lost`. A reviewer whose machine dropped runs its review once more, on the box.

Only team workers and reviewers go remote; a single `coding_agent_run` always runs on the box.

## Security

- **The owner's secrets in the secret store only.** The SSH private key (`MACHINE_<id>_SSH_KEY`) and the AWS keys (`MACHINE_<id>_AWS_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY`) are rows of the coding secret store under the device scope `@coding-machines`, sealed like the owner's secrets and outside every owner surface. The store file holds the public half only; no route answer, tool result, log or error carries a key (a machine says `hasKey`). For one connection the key exists as a 0600 file in a private 0700 temp folder, removed after. The store file and the ledger are denied to every run by name (`DATA_SECRET_FILES`; the store file also in `HARD_SEGMENTS`). One private key lives outside the store: an EC2 instance's own ed25519 HOST key, which the box hands to cloud-init in the launch user-data (below) and keeps no copy of.
- **Pinned host key.** Every connection runs `BatchMode=yes`, `StrictHostKeyChecking=yes` against a known_hosts file holding the pinned key alone, `IdentitiesOnly=yes`, `ForwardAgent=no`, no agent socket, and of the box's environment only `PATH`, `HOME`, `USER`, `LOGNAME` and `LC_ALL`. A changed key fails, clearly, and nothing is overwritten. For EC2 the box makes the instance's ed25519 host key pair itself and hands it to cloud-init in the user-data, so the public half is pinned in the ledger before first contact; the login key pair is the machine's own (its private half is the SSH key row, made at the first launch).
- **Nothing secret on the remote disk.** Credentials travel by env for one run; the workspace is wiped after each run (kept only when its work could not be brought back, step 7). What does stay on the machine: Claude Code's own session files under the login user's `~/.claude/` (the transcript of the run, not the credential), and on an EC2 instance its disk until termination.
- **EC2 calls scoped to the box's tag.** Every instance is tagged at launch with `clawbox-coding=<box id>` (the stable `dev_…` id from `portal-heartbeat.ts`), `clawbox-machine=<machine id>` and `clawbox-launched-at=<ISO time>`. Every `DescribeInstances` filters on the box tag, and before each Start, Stop or Terminate the instance is described again with that filter and its tags re-checked: an untagged instance, or another box's, is never touched. AWS's error text is never repeated (it can carry account ids), only its error name mapped to a reason word. IMDSv2 is required on launched instances. The AWS keys need `ec2:DescribeInstances`, `RunInstances`, `StartInstances`, `StopInstances`, `TerminateInstances`, `CreateTags` (tag-on-create), `DescribeImages` and, with a launch template, `DescribeLaunchTemplateVersions`.
- **Who.** The Machines routes take the owner's browser session or the MCP bearer, same origin only; a signed-in non-owner is 403 `owner_only`. The MCP tools are registered only while the coding agent is switched on and ready.

**What a remote run lacks:** the ClawBox MCP tools (`team_message`, browser, media, run-read tools), the inputs and evidence folders and every `CLAWBOX_` variable, the PostToolUse hook (so `coding_run_message` is not delivered mid-turn), the box's file deny rules and sandbox (systemd scope, CPU weight), the shared `node_modules`. The brief tells it so.

## Cost cap (EC2 only)

- **Ledger.** One entry per time an instance ran: `{ instanceId, machineId, type, volumeGb, startedAt, stoppedAt, terminatedAt }` plus its pinned host key and when its last holder freed it (the idle clock survives a restart). A NEW instance the box cannot write into the ledger is terminated at once (`ledger_unwritable`). A warm start whose ledger write fails is stopped again and the acquire refused (`ledger_unwritable`). A running instance the ledger does not count and cannot count now is never handed out, and the sweep stops it (its lifetime still ends it). A failed write that records a stop, a termination or a release is only logged. SSH hosts cost nothing and write nothing.
- **Price table.** EUR per on-demand hour per instance type and EUR per GB-month of EBS (`coding_machines_cloud_prices`; defaults in `DEFAULT_CLOUD_PRICES`, rough eu-central-1 figures). A type with no price is never started; one that lost its price after it ran is counted at the dearest price in the table, never as free.
- **Spend.** Running hours × the type's price, plus the disk from first start to termination (stopped too), in the UTC month. `cloudBudgetStatus` answers month, cap, spent, left, forecast (this month's spend carried on in a straight line) and `level` (`ok` / `warn` / `capped`); it reads the ledger file and config, never AWS, and an unreadable ledger answers `capped`.
- **Cap.** `coding_machines_cloud_cap_eur`, default EUR 200. At 80% the owner is told once a month (desktop notice and Telegram, `announceCloudBudget`). At 100% no instance starts (acquire refused `budget_capped`, the run goes to the box with that note) and a running one is stopped as soon as its holder lets it go, never mid-task.
- **Idle stop and lifetime.** An instance with no holder is stopped after `idleMinutes` (20) and TERMINATED `ttlHours` (8) after its launch tag (AWS's LaunchTime restarts with every start). A sweep at server start (+60 s, `src/instrumentation.ts`), before each acquire, after an idle timeout and every 3 minutes (`EC2_SWEEP_MS`) re-reads the instances from AWS by tag and terminates any past its lifetime, any whose host key the box does not know and any of a removed machine. Removing an EC2 machine terminates its instances first and is refused when AWS cannot be reached or does not confirm every one of them ended; when its keys are refused (`aws_auth`) or gone (`no_key`) the removal goes ahead and deletes the keys, so an instance still running then is left to the owner to end in AWS.
- The "Remote machines" card shows spent / left / forecast and edits the cap and prices; the team page shows the same (see above); `coding_machine_list` prints it.

## Off by default

The whole feature sits behind one owner switch, **Remote machines** (`machinesEnabled`, config key `coding_agent_machines_enabled`), OFF unless it is exactly `true` — missing is off. It is read and saved like the other coding settings: on the status, `POST coding-agent/enable` (the panel; the owner's alone, a signed-in non-owner is 403), `POST coding-agent/settings` and `coding_settings_set`'s `machines_enabled`.

While it is off:

- **Settings → Coding Agent**: the "Remote machines" card is the switch and one line on what it does — no list, no budget (its one Machines read is refused; a 403 for a non-owner draws no card) — and no role has a "Runs on" select; `POST coding-agent/enable` answers 409 `machines_off` for a `rolePlacement` unless the same body turns the switch on.
- **Routes**: every Machines route (list, add, remove, probe, test, budget) answers 409 `{ kind: "machines_off" }` once the caller is admitted (a non-owner is still 403), before any machine, ledger or budget file is read. `POST coding-agent/team` answers 409 `{ kind: "machines_off", code: "machines_off" }` for any `machines` value, before the store is read; `POST coding-agent/settings` answers 409 `machines_off` for a `rolePlacement` unless the same body turns the switch on.
- **MCP**: the `coding_machine_*` tools, `coding_team_run`'s `machines` and `coding_settings_set`'s `worker_machine` / `reviewer_machine` answer CONFLICT "Remote machines are off on this ClawBox." with the next step to turn on Remote machines in Settings → Coding Agent; `coding_settings_get` says `machines_enabled: off` and leaves the placement line out.
- **Runs**: `placeTeamRun` returns the box before it reads the role setting, a machine, the ledger or the budget, whatever the setting, the team's override or a planner pin says; `placeRun` takes the switch as `enabled` and answers the box with no note when it is not `true`.
- **Team page**: no budget line (its Machines read is refused).

Turning it off deletes nothing: the saved machines, their keys, the role setting and the budget stay, and come back as they were when it is turned on. The EC2 sweep does not read the switch: its timer is armed on every box, so an instance a box left running is still stopped and terminated after the owner turns the switch off; with no EC2 machine a pass reads the machines file and the ledger file (both absent: nothing) and never loads the AWS SDK or calls AWS.

## Tests

`src/tests/unit/coding-machines*.test.ts`, `coding-team-remote.test.ts`, `mcp-coding-machine-tools.test.ts`, `src/tests/routes/coding-agent/machines*.test.ts`, `src/tests/components/coding-agent-machines-card.test.tsx`; the switch also in `coding-settings-shape.test.ts`, `mcp-coding-settings-tools.test.ts`, `mcp-coding-team-tools.test.ts`, the `settings`, `enable` and `team` route tests, `coding-agent-settings-panel.test.tsx` and `coding-team-page.test.tsx`. The by-hand smoke against a real SSH host and a real EC2 account is `docs/coding-machines-smoke.md`; no test or CI job runs it.
