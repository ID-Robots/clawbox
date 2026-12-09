/**
 * Which `install.sh --step <name>` invocations the web server may start as
 * root, and which of them are allowed to touch the network and the source tree.
 *
 * The privilege hand-off is: clawbox-setup (User=clawbox) →
 * `systemctl start clawbox-root-update@<step>.service` → install.sh as root.
 * The sudoers grants name four exact instances (chpasswd, set_hostname,
 * restart_ap, llamacpp_install) — but systemd will start
 * `clawbox-root-update@anything.service` for anyone who can reach it by another
 * route, so the step name is still attacker-influenced input on the root side
 * of the boundary, and the only real check is whatever the root-owned
 * entrypoint does with it. That check lives in config/clawbox-root-step.sh,
 * which is installed root-owned outside the clawbox-writable tree; the lists
 * here are the same data for the TypeScript side, and `root-steps.test.ts` pins
 * the two together. TASK-445.
 */

/**
 * Every step the WEB SERVER can start as root, from anywhere — the UI buttons,
 * the updater, the wizard's hand-offs. This is the outer bound of that surface,
 * and it is deliberately narrower than install.sh's DISPATCH_STEPS (48) and than
 * the root dispatcher's own allow-list: those two also cover steps only an
 * operator ever runs by hand.
 *
 * It is enforced root-side by config/clawbox-run-root-step.sh, the single
 * command config/clawbox-sudoers grants for this purpose. Adding a name here is
 * adding a passwordless root entrypoint — review it as a privilege decision.
 * The two lists are pinned together by src/tests/unit/root-steps.test.ts.
 * TASK-539.
 */
export const WEB_ROOT_STEPS: readonly string[] = [
  "ai_tools_install",
  "apt_update",
  "bootstrap_updater",
  "chpasswd",
  "chromium_install",
  "clawkeep_install",
  "cloudflared_install",
  // The setup wizard's "Choose your assistant" step on a unified-image box
  // (TASK-1149): locks the box to OpenClaw or Hermes, provisions that agent
  // and takes the other off the box, started by /setup-api/setup/edition.
  //
  // The swap's privilege shape (see harness_swap below): the clawbox ACCOUNT
  // can write `data/edition-select.env` and start the step, so install.sh's
  // VALUE gate is the boundary — the same parser as the swap's request — plus
  // one rule of its own that keeps this from being a free swap: the step acts
  // only while the root-owned lock reads `unselected` (or finishes, for the
  // SAME agent, an activation the root side itself marked as cut short). No
  // deployed box has that value. Off UI_ROOT_STEPS for the swap's reason.
  "edition_select",
  // The memory-search embedder's GGUF (data/embed/models), for the Memory
  // Shard wizard's first-run download. Started only by an owner-only route,
  // never by install/run-step — so NOT on UI_ROOT_STEPS, like openclaw_tts.
  "embed_model",
  "ffmpeg_install",
  "fix_git_perms",
  "gateway_setup",
  // Settings → Browser → Install Google Chrome (TASK-2897): Google's own apt
  // repository, keyring and package, the step every full install of a PC runs.
  // Started only by /setup-api/browser/manage's owner-only `install-chrome`,
  // never by install/run-step — so NOT on UI_ROOT_STEPS, like embed_model: a
  // root install is the person's decision, and the agent's bearer reaches
  // install/run-step.
  "google_chrome_install",
  // The owner's harness swap (Settings → Harness, 2026-09-07): OpenClaw ↔
  // Hermes on a provisioned box, started by /setup-api/harness/swap.
  //
  // The same privilege decision as set_timezone, with the same shape: the
  // launcher is granted with no argument spec, so this is a capability of the
  // clawbox ACCOUNT — the agent's shell, the Terminal app and a coding run can
  // all write `data/harness-swap.env` and start the step. The VALUE gate is
  // the boundary: install.sh's `read_configured_harness_swap` parses that file
  // (never sources it), refuses anything but the plain file the route writes,
  // takes exactly `openclaw` or `hermes` as the target, and refuses a request
  // older than an hour. The worst outcome is a swap the owner did not ask for
  // — loud in the journal and on the desktop, and reversible with the same
  // button — and the harness being swapped to is installed and proved to run
  // BEFORE the edition lock flips, so a failed install changes nothing.
  //
  // Off UI_ROOT_STEPS, like set_timezone: `install/run-step` is reachable by
  // the MCP bearer, and a harness swap is the person's decision.
  "harness_swap",
  "hermes_edition",
  "llamacpp_install",
  "llamacpp_runtime",
  "nvidia_jetpack",
  "ollama_install",
  "openclaw_config",
  "openclaw_install",
  // The updater asks this before an update's openclaw_install, with the gateway
  // still running: install.sh takes the step's fast path when everything is
  // already at the pin, and otherwise changes nothing. A strict subset of
  // openclaw_install, which is on this list already — no new capability.
  "openclaw_install_fast",
  "openclaw_patch",
  "openclaw_setup",
  "openclaw_tts",
  "performance_mode",
  "post_update",
  "rebuild_reboot",
  "restart_ap",
  // ClawKeep → Security scan → "Enable auto fixes" (TASK-3301): installs the
  // pending distro SECURITY updates. A capability of the clawbox account like
  // every name here, and bounded by reading nothing that account can write:
  // install.sh decides the packages (a `-security` pocket only), the exclusions
  // (held, NVIDIA/L4T/CUDA, kernel, firmware, boot loaders), refuses a plan
  // that would change anything else, never waits on a busy apt and never
  // reboots. The worst a stray start can do is install those updates. Started
  // only by the scan when the owner ticked the box; off UI_ROOT_STEPS, so
  // `install/run-step` (the agent's bearer) cannot.
  "security_updates",
  "set_hostname",
  // The owner's timezone, applied to the OS with `timedatectl set-timezone`.
  //
  // Read this as the privilege decision it is. `config/clawbox-sudoers` grants
  // the launcher with NO argument spec (deliberately — the comment there says
  // so), so adding a name to this list grants the capability to the `clawbox`
  // ACCOUNT, not to one route: anything running as `clawbox` — the agent's
  // shell, the Terminal app, the coding agent — can start
  // `clawbox-run-root-step.sh set_timezone`, and it can write
  // `data/timezone.env` too. What bounds it is the VALUE gate, not
  // unreachability: install.sh's `read_configured_timezone` parses that file
  // (never sources it), refuses traversal, absolute paths, option injection and
  // shell metacharacters, and then requires the name to be one systemd's own
  // `timedatectl list-timezones` carries — and it refuses the file outright if
  // it is not the plain file the route writes. The worst outcome is a wrong
  // clock: the value gate bounds what can reach `timedatectl`, and this API's
  // GET reports the live `/etc/localtime` rather than the recorded value, so a
  // wrong one is visible instead of silent.
  //
  // Off UI_ROOT_STEPS, like set_hostname, so `install/run-step` — the endpoint
  // the agent's bearer reaches with a step NAME — cannot start it. TASK-514.
  "set_timezone",
  // Settings → System → Users (TASK-1256): create / remove a ClawBox user's Linux
  // account. Each reads ONE record from a 0600 file under data/, like
  // chpasswd, and install.sh holds them to accounts in `clawbox-users` — never
  // root, never the owner. Owner-cookie-only routes start them
  // (src/app/setup-api/users/route.ts); off UI_ROOT_STEPS so
  // `install/run-step`, which the agent's bearer reaches, cannot.
  "user_add",
  "user_remove",
  "vnc_install",
  "vnc_refresh",
  // The Local AI tab's two engine installs (2026-09-15): Kokoro through
  // /setup-api/tts/install, faster-whisper through /setup-api/whisper
  // `{action:"install-engine"}`. Both routes refuse the MCP bearer, and both
  // steps are off UI_ROOT_STEPS for the reason openclaw_tts is — a root
  // install is the person's decision. install.sh force-installs neither any
  // more (owner's ruling: nothing but the llama.cpp runtime and Gemma 4), so
  // these are the ONLY way an engine reaches a box.
  "voice_kokoro_install",
  "voice_whisper_install",
];

export function isWebRootStep(step: string): boolean {
  return WEB_ROOT_STEPS.includes(step);
}

/**
 * The root steps an x86 PC's root side can actually run (TASK-2418).
 *
 * WEB_ROOT_STEPS is the appliance's list: install.sh implements every one. The
 * two x86 installs implement fewer, and a step that is not here is not one
 * an update cut short — no repair command adds it, so a refusal must not
 * send the owner to one. `embed_model` is the case that did: Memory Shard's
 * "On this box" told an x86 owner to re-run the installer's launcher step
 * for a step that installer has never had.
 *
 *  - X64_INSTALL_ROOT_STEPS: what install-x64.sh's root dispatcher
 *    (scripts/x64-migration/clawbox-x64-root-step.sh) runs — its
 *    INSTALLER_STEPS plus the steps it implements itself. Everything else it
 *    refuses: "has no implementation on the x64 install".
 *  - X64_DESKTOP_ROOT_STEPS: what the desktop integration package grants and
 *    its worker runs (the launcher allow-list in
 *    scripts/x64-migration/build-package.py, the cases of
 *    scripts/x64-migration/clawbox-x64-step.sh).
 *
 * src/tests/unit/root-steps.test.ts pins both to those scripts.
 */
export const X64_INSTALL_ROOT_STEPS: readonly string[] = [
  "apt_update",
  "chpasswd",
  "chromium_install",
  "clawkeep_install",
  "cloudflared_install",
  "ffmpeg_install",
  "fix_git_perms",
  "gateway_setup",
  "google_chrome_install",
  "llamacpp_install",
  "ollama_install",
  "openclaw_config",
  "openclaw_install",
  "openclaw_patch",
  "openclaw_setup",
  "performance_mode",
  "post_update",
  "restart_ap",
  "set_hostname",
  "set_timezone",
  "user_add",
  "user_remove",
  "vnc_install",
];

/** Which x86 install a PC's root side is. */
export type X64RootSide = "desktop" | "install";

/**
 * The owner's sentence for a step this PC's install does not have (TASK-2418):
 * not an update cut short, so it names no repair command — a command that
 * cannot add the step would only send the owner round in a circle.
 */
export function rootStepNotImplementedMessage(step: string, side: X64RootSide): string {
  const install = side === "desktop" ? "the ClawBox desktop integration" : "the x86 install (install-x64.sh)";
  return `This PC cannot run the root step "${step}": ${install} does not implement it — `
    + "it exists only on the ClawBox appliance (Jetson) install, and no repair command adds it.";
}

/**
 * The x86 root sides' own refusal of a step they do not have, as the unit's
 * journal carries it: install-x64.sh's dispatcher
 * (clawbox-x64-root-step.sh) and the desktop integration's worker
 * (clawbox-x64-step.sh). Anchored to those lines.
 */
const X64_ROOT_SIDE_REFUSAL: ReadonlyArray<readonly [X64RootSide, RegExp]> = [
  ["install", /^clawbox-root-step: step '[a-z0-9_]+' has no implementation on the x64 install$/m],
  ["desktop", /^Error: [a-z0-9_]+ is not supported by this desktop integration$/m],
];

/**
 * A failed root step's reason as the owner reads it: the x86 root side's terse
 * refusal of a step it does not implement becomes
 * {@link rootStepNotImplementedMessage}; any other reason comes back as it was.
 */
export function explainRootStepFailure(step: string, reason: string): string {
  const said = reason.trim();
  for (const [side, pattern] of X64_ROOT_SIDE_REFUSAL) {
    if (pattern.test(said)) return rootStepNotImplementedMessage(step, side);
  }
  return reason;
}

export const X64_DESKTOP_ROOT_STEPS: readonly string[] = [
  "apt_update",
  "bootstrap_updater",
  "chpasswd",
  "chromium_install",
  "clawkeep_install",
  "cloudflared_install",
  "ffmpeg_install",
  "fix_git_perms",
  "gateway_setup",
  "llamacpp_install",
  "nvidia_jetpack",
  "openclaw_config",
  "openclaw_install",
  "openclaw_patch",
  "openclaw_setup",
  "performance_mode",
  "post_update",
  "rebuild_reboot",
  "set_timezone",
  "user_add",
  "user_remove",
  "vnc_install",
  "vnc_refresh",
];

/**
 * Steps a UI button may start. A subset of WEB_ROOT_STEPS: anything that
 * reboots, rewrites networking or wipes state stays out, so a one-tap
 * escalation surface never exists.
 */
export const UI_ROOT_STEPS: readonly string[] = [
  "cloudflared_install",
  "vnc_install",
  "vnc_refresh",
  "chromium_install",
  "ai_tools_install",
  "ollama_install",
  "llamacpp_install",
  "ffmpeg_install",
  "openclaw_install",
  "openclaw_setup",
  "openclaw_patch",
  "openclaw_config",
  // NOT openclaw_tts, voice_kokoro_install or voice_whisper_install. The
  // on-device engine installs (Settings → Local AI → Install) are on
  // WEB_ROOT_STEPS because the web server starts them, but only through
  // /setup-api/tts/install and /setup-api/whisper, which refuse the MCP
  // bearer: a root install is the person's decision. Listing them here would
  // offer them to install/run-step as well, which the agent's bearer can reach.
  "clawkeep_install",
];

/**
 * Steps that are allowed to run install.sh's self-update bootstrap —
 * `git fetch` + `git reset --hard origin/<branch>` + re-exec.
 *
 * Everything else runs with `CLAWBOX_INSTALL_BOOTSTRAPPED=1` pre-set so the
 * bootstrap block is skipped. It used to run on EVERY `--step`, which meant a
 * password change reached out to the network and hard-reset the source tree
 * before touching /etc/shadow: the journal shows it firing for `chpasswd`,
 * `set_hostname` and `validate_services`. A credential change must not depend
 * on GitHub being reachable, and must not be a vector for pulling new code.
 * TASK-445.
 */
export const SELF_UPDATING_ROOT_STEPS: readonly string[] = [
  "bootstrap_updater",
  "git_pull",
  "build",
  "rebuild",
  "rebuild_reboot",
  "post_update",
  "update_smoke",
];

export function isUiRootStep(step: string): boolean {
  return UI_ROOT_STEPS.includes(step);
}

export function maySelfUpdate(step: string): boolean {
  return SELF_UPDATING_ROOT_STEPS.includes(step);
}
