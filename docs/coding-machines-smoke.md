# Coding Machines — the opt-in smoke

The ONE by-hand check of the coding Machines (TASK-3655) against a real SSH
host and a real AWS account. No test or CI job runs it: it costs money, needs
the operator's own AWS keys and leaves things behind until the clean-up is
done. The unit, route and component tests cover the logic with fakes; this
covers what only the real world can — ssh, cloud-init, AWS tags, the idle stop
and the lifetime. How the feature works is in
[docs/agents/coding-machines.md](agents/coding-machines.md).

Every address, name and id below is a placeholder (`203.0.113.10`,
`example.com`, `i-0123456789abcdef0`, `ami-0123456789abcdef0`): put in your
own, and never paste real ones into an issue, a pull request or a commit.

## Prerequisites

- **A ClawBox on the build under test**, which the operator owns (the steps
  use the owner's Settings). The coding agent is switched on, and the team's
  worker and reviewer roles use a provider that can travel: ClawBox AI
  (signed in) or an Anthropic API key or OAuth account. An OpenAI (Codex) role
  always stays on the box (`not_remote_capable`).
- **A throwaway git project** in the owner's project folder, for example
  `~/Projects/machines-smoke`, with one commit (`git init`, a `README.md`,
  `git commit`). It must be a folder project, not inside the ClawBox checkout:
  a team working in place never goes remote.
- **Remote machines switched on**: Settings → Coding Agent, the "Remote
  machines" card's switch. It is off by default, and while it is off the card
  has no **Add SSH host** or **Add EC2 machine** and every Machines route
  answers `machines_off`.
- **A throwaway SSH host** the box can reach, for example a small VM at
  `203.0.113.10` (or `smoke.example.com`): Linux, `git` and `node` on the login
  shell's PATH, `curl` (the machine test installs Claude Code when it is
  missing), at least 2 GiB free in the user's home, and a dedicated user, for
  example `smoke`. Make a key pair WITHOUT a passphrase for it on your own
  computer (`ssh-keygen -t ed25519 -N "" -f ./smoke-key`) and put
  `smoke-key.pub` in that user's `~/.ssh/authorized_keys`. Read the host's own
  fingerprint there: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`.
- **An AWS account of the operator's own**, with:
  - an IAM user (or role keys) for this smoke only, allowed
    `ec2:DescribeInstances`, `ec2:RunInstances`, `ec2:StartInstances`,
    `ec2:StopInstances`, `ec2:TerminateInstances`, `ec2:CreateTags` and
    `ec2:DescribeImages` (plus `ec2:DescribeLaunchTemplateVersions` with a
    launch template, and `ec2:DescribeVolumes` for the clean-up check) — and its access key id and secret;
  - an AMI that already carries cloud-init, `git`, `node` and Claude Code for
    its login user (for example an Ubuntu image where `ubuntu` ran Anthropic's
    native installer, so `~/.local/bin/claude` exists). The box never installs
    anything on an instance: the EC2 test is a dry run, and a run on an
    instance without Claude Code counts as a lost machine and ends up on the
    box;
  - a subnet that gives instances a public IPv4 address, and a security group
    that lets the box in on port 22;
  - the AWS CLI on the operator's own computer, signed in to that account, for
    the checks below.
- The instance type you use has a price on the "Remote machines" card in
  Settings → Coding Agent, under Monthly cloud budget → Prices (`t3.medium` and `t3.large` are in the default table). An
  unpriced type is never started.

## 1. SSH host

1. Settings → Coding Agent, the "Remote machines" card → **Add SSH host**: name `smoke-ssh`,
   host `203.0.113.10`, port `22`, user `smoke`, and paste the private key
   (`smoke-key`, the whole file): the card asks for every field before it
   reads the key. Press **Read the host key**; nothing is saved yet.
2. Compare the fingerprint the card shows with the one you read on the host.
   They must be the same; if not, stop. Press **It matches — save**.
   - Expected: the machine is listed with its fingerprint, never the key
     itself (`coding_machine_list` says `has_key: true`).
3. Press **Test** on `smoke-ssh`.
   - Expected: "Ready: git, node and Claude Code are there." with the free
     disk (on a host without Claude Code: "This test installed Claude Code.").
4. In the Coding Agent settings, set the worker's and the reviewer's **Runs
   on** to `smoke-ssh`.
5. In the chat, ask for a coding team in the throwaway project with a small
   goal of independent tasks, for example: "Start a coding team in
   machines-smoke with two separate tasks: add a file `hello.txt` containing
   hello, and add a file `bye.txt` containing bye, each with a test that reads
   it." (The assistant's `coding_team_run` may instead name
   `machines: "smoke-ssh"`; either way the team uses the machine.)
   - Check the plan has at least two tasks before going on: a one-task plan
     runs as one ordinary run, which always stays on the box, so the checks
     below would fail with no remote fault. Ask again if it has one.
6. While it runs, on the host: `ls ~/clawbox-work` shows one workspace per
   run, and `ps -u smoke` shows `claude`.
7. When the team settles, check:
   - **Where it ran**: the team page's "Where it ran" says the worker and
     the reviewer "ran on smoke-ssh", and the chart names `smoke-ssh` under
     their models.
   - **Commits came back**: the board has "Worker run-… ran on smoke-ssh: N
     commit(s) came back", and `git -C ~/Projects/machines-smoke log --oneline
     --all` on the box shows the worker's commit on the team's branch,
     `hello.txt` included.
   - **Workspace gone**: `ls -A ~/clawbox-work` on the host is empty.
   - **No credential on the host**: `grep -rIl -e ANTHROPIC -e CLAWBOX_AI
     ~/clawbox-work 2>/dev/null` finds nothing, and the run's environment is
     not in any file (Claude Code's own session files under `~/.claude/` hold
     the conversation, never the key).
8. Optional, the pinned key: on the host, rotate the host key
   (`sudo ssh-keygen -A` after moving the old keys away, then restart sshd)
   and press **Test** again — expected a failed test saying the host presents
   a different key than the one saved, and the stored key unchanged. Put the old keys back.

## 2. EC2 machine

1. Settings → Coding Agent, the "Remote machines" card → **Add EC2 machine**: name `smoke-ec2`,
   region (for example `eu-central-1`), instance types `t3.medium`, AMI
   `ami-0123456789abcdef0`, subnet and security group, idle stop **5**
   minutes, lifetime **1** hour, user `ubuntu`, and the access key pair.
   - Expected: listed, no key shown. Nothing starts: `aws ec2
     describe-instances --filters Name=tag-key,Values=clawbox-coding` lists
     nothing new.
2. Press **Test**.
   - Expected: "Ready: its AWS keys work and its launch settings pass a dry
     run. Nothing was started." Still no instance.
3. Note the machine's id (`m-…`: ask the assistant for `coding_machine_list`;
   the card does not show ids). Set the worker's and the reviewer's **Runs on** to `smoke-ec2` and start the same
   team as above (or `machines: "smoke-ec2"`), again checking its plan has at
   least two tasks.
4. While it runs:
   - `aws ec2 describe-instances --filters Name=tag:clawbox-machine,Values=<machine id>
     --query 'Reservations[].Instances[].[InstanceId,State.Name,Tags]'`
     shows ONE instance (for example `i-0123456789abcdef0`), `running`,
     tagged `clawbox-coding=dev_…` (this box), `clawbox-machine=<machine id>`,
     `clawbox-launched-at=<time>` and `Name=clawbox-smoke-ec2`; its volume
     carries the same tags.
   - The "Remote machines" card's Monthly cloud budget shows a spent amount above
     zero, what is left and a forecast; the team page shows the same.
5. When the team settles, check the commits came back and the team page says
   "ran on smoke-ec2", as in step 1.7.
6. **Warm reuse**: start a second tiny team within the idle time. Expected:
   the same instance id, no second instance.
7. **Idle stop**: after the last team, wait the idle minutes plus up to three
   minutes. Expected: `State.Name` `stopped`, and the ledger entry closed (the
   spent amount stops growing, apart from the disk).
8. **Lifetime**: one hour after `clawbox-launched-at` (plus up to three
   minutes, the sweep), the instance is `terminated` — whether it was stopped
   or not.
9. Optional, the cap: set the monthly cloud budget just below what was spent.
   Expected: the owner gets the cloud-budget notice once (desktop, and
   Telegram when a bot is connected), and a new team placed on `smoke-ec2`
   "ran on this ClawBox: the monthly cloud budget is spent"; no instance
   starts. Put the budget back.

## 3. Clean-up

1. Set the worker's and the reviewer's **Runs on** back to This ClawBox (`local`).
2. Remove `smoke-ec2` and `smoke-ssh` on the "Remote machines" card. Removing the
   EC2 machine terminates its instances first; then check
   `aws ec2 describe-instances --filters Name=tag-key,Values=clawbox-coding
   --query 'Reservations[].Instances[].[InstanceId,State.Name]'` lists none
   that is not `terminated`, and that no volume tagged `clawbox-coding` is
   left (`aws ec2 describe-volumes --filters Name=tag-key,Values=clawbox-coding`).
3. In AWS: delete the smoke IAM user's access keys (or the user), and the AMI
   and its snapshot if they were made for this.
4. On the SSH host: remove `smoke-key.pub` from `authorized_keys`, delete
   `~/clawbox-work` and `~/.claude` of the `smoke` user (or the user, or the
   VM). Delete `smoke-key` from your own computer.
5. Delete the throwaway project on the box.
6. Write the results down without addresses, account ids or instance ids: what
   passed, what did not, and the box's version.
