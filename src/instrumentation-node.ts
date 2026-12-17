/**
 * Node.js-only instrumentation logic.
 * Auto-starts the WebSocket terminal server (node-pty) as a child process,
 * and re-establishes the Cloudflare Quick Tunnel if remote access was on
 * before the last shutdown.
 * Loaded via require() from instrumentation.ts to avoid Edge Runtime warnings.
 */
import { spawn, type ChildProcess } from 'child_process'
import path from '@/lib/runtime-path'
import fs from 'fs'
import { withCapabilityDrop } from './lib/capability-drop'
import { CONFIG_ROOT } from './lib/config-store'
import { envPort } from './lib/port-probe'

/**
 * How long a child that keeps dying is left alone between attempts: its own
 * floor for the first restart, doubling to a minute.
 *
 * The terminal server used to be a flat 2 s with no cap, so a child that could
 * not start AT ALL — which is what a box whose npx cache had no `tsx` had —
 * was re-spawned every two seconds for the life of the process. The causes
 * that remain (a node-pty ABI mismatch after a kernel bump, a model file
 * llama.cpp cannot download) fail exactly the same way, so both children here
 * share the ceiling.
 */
const CHILD_RESTART_MAX_MS = 60_000
const TERMINAL_RESTART_MIN_MS = 2_000
const LLAMACPP_RESTART_MIN_MS = 5_000
/**
 * How long a replacement waits for the child it just SIGTERM'd to actually go
 * before starting anyway. Only a dev hot-reload gets here — in production
 * `register()` runs once per process, so there is never a child to replace.
 */
const TERMINAL_REPLACE_GRACE_MS = 2_000
/**
 * How often to look again for a server file that is not there. Same duration as
 * the backoff ceiling, but a different question — a missing file is not a crash
 * loop — so it gets its own name rather than borrowing that constant's meaning.
 */
const TERMINAL_MISSING_FILE_RECHECK_MS = 60_000

/**
 * What scripts/terminal-server.mjs answers on GET /. The "is it already up?"
 * probe matches on it so that only OUR server counts; the two copies of the
 * string are pinned together by src/tests/unit/instrumentation-terminal-server.test.ts.
 */
const TERMINAL_SERVER_BANNER = 'ClawBox Terminal WebSocket Server'

/**
 * Milliseconds from a monotonic source, for measuring how long a child stayed
 * up. Never `Date.now()`: these boxes boot with no RTC and step the clock the
 * moment NTP first reaches the internet — which is the very window this
 * backoff exists for, and a backwards step would freeze it at the ceiling
 * while a forwards one would reset it mid-crash-loop.
 */
function uptimeClockMs(): number {
  return performance.now()
}

let terminalChild: ChildProcess | null = null
let terminalStopping = false
/**
 * Which call to startTerminalServer() owns the supervision loop. A second call
 * (a dev hot-reload) kills the previous child, whose `close` would otherwise
 * schedule a restart from the OLD closure — two chains, each with its own
 * backoff, racing for :3006 while `terminalChild` tracks only one of them.
 */
let terminalGeneration = 0
let llamaCppChild: ChildProcess | null = null
let llamaCppStopping = false
let llamaCppRestartDelayMs = LLAMACPP_RESTART_MIN_MS
/**
 * A restart this supervisor has already armed. Held so a deliberate stop can
 * cancel it: `llamaCppStopping` alone cannot, because startLlamaCppServer
 * clears that flag as its first act, so a timer firing after the stop un-stops
 * the very thing that stopped it — the owner switches Local AI off in Settings
 * and gigabytes come back a minute later. Beta's window for that was a fixed
 * 5 s; the backoff above stretches it to a minute, so it is cancelled properly
 * now rather than raced.
 */
let llamaCppRestartTimer: ReturnType<typeof setTimeout> | null = null
/**
 * Bumped by every deliberate stop. bootLlamaCppServer takes a copy on the way
 * in and refuses to spawn if it has moved, because cancelling a timer cannot
 * cancel a start that has ALREADY begun: the dynamic imports, the config read
 * and the pid probe all await, and startLlamaCppServer clears
 * `llamaCppStopping` before any of them. Without this, an owner's "off" that
 * lands a few hundred milliseconds behind a retry is simply overtaken by it.
 */
let llamaCppStopGeneration = 0
let llamaCppStartPromise: Promise<LlamaCppStartStatus> | null = null
/** The stop generation {@link llamaCppStartPromise} was created under. */
let llamaCppStartGeneration = -1
let cleanupRegistered = false

/**
 * Drop the armed retry, and nothing else. Safe to call whenever a retry has
 * become pointless — a child is running again — because it does NOT touch the
 * backoff.
 */
function cancelPendingLlamaCppRestart() {
  if (llamaCppRestartTimer) {
    clearTimeout(llamaCppRestartTimer)
    llamaCppRestartTimer = null
  }
}

/**
 * The supervision chain is over: cancel the armed restart, disown any start
 * already in flight, and put the backoff back at its floor. Deliberate stops
 * only — a retry must NOT come through here, or the delay would reset on every
 * attempt and the crash loop would be flat 5 s again, which is the defect this
 * file was rewritten for.
 */
function endLlamaCppSupervision() {
  cancelPendingLlamaCppRestart()
  llamaCppStopGeneration++
  llamaCppRestartDelayMs = LLAMACPP_RESTART_MIN_MS
}

function cleanupChildren() {
  terminalStopping = true
  if (terminalChild) {
    try { terminalChild.kill('SIGTERM') } catch {}
    terminalChild = null
  }
  llamaCppStopping = true
  endLlamaCppSupervision()
  if (llamaCppChild) {
    try { llamaCppChild.kill('SIGTERM') } catch {}
    llamaCppChild = null
  }
}

function registerCleanupHandlers() {
  if (cleanupRegistered) return
  cleanupRegistered = true
  process.on('exit', cleanupChildren)
  process.on('SIGTERM', cleanupChildren)
  process.on('SIGINT', cleanupChildren)
}

export function startTerminalServer() {
  registerCleanupHandlers()
  // Guarded, not `|| '3006'`: production-server.js proxies /terminal-ws to
  // envPort(TERMINAL_WS_PORT, 3006), so a malformed value there falls back to
  // 3006 while the raw string here would have the child `listen(NaN)` on a
  // random port. The proxy and the server would then disagree silently and the
  // terminal would be unreachable with nothing saying why.
  const PORT = String(envPort(process.env.TERMINAL_WS_PORT, 3006))
  // The checkout, reached the way every other server module reaches it — NOT
  // the cwd. In production the cwd is `.next/standalone` (the Next standalone
  // server chdirs there), and the copy of this script that lands in that tree
  // is a build artefact that only refreshes on a full rebuild.
  const serverPath = path.join(CONFIG_ROOT, 'scripts', 'terminal-server.mjs')
  const generation = ++terminalGeneration
  // Per call, deliberately unlike the llama.cpp counter, which is module state:
  // a second call here only ever happens on a dev hot-reload, and that is a new
  // supervision chain rather than a continuing crash loop. Production has one
  // generation for the life of the process.
  let restartDelayMs = TERMINAL_RESTART_MIN_MS
  terminalStopping = false

  // Kill any leftover child from previous hot-reload. `terminalChild` is
  // deliberately NOT cleared here: it stays the marker of "we still own a child"
  // until that child is actually gone, so a further reload during the wait below
  // takes this same branch instead of the probe.
  const replaced = terminalChild
  if (replaced) {
    try { replaced.kill('SIGTERM') } catch {}
  }

  if (replaced) {
    // Replacing OUR OWN child, so the probe below must not run: a child that
    // has been signalled but has not finished dying still answers the banner,
    // and "already running" would then leave this generation with no child at
    // all — the dying one's `close` is discarded as stale by the generation
    // guard. Wait for it to go instead, and start anyway after a grace period
    // so a child that ignores SIGTERM cannot strand the Terminal.
    let launched = false
    const launch = () => {
      if (launched) return
      launched = true
      if (terminalChild === replaced) terminalChild = null
      startServer()
    }
    replaced.once('close', launch)
    setTimeout(launch, TERMINAL_REPLACE_GRACE_MS)
    return
  }

  // Is it already up? Only OUR server counts: :3006 is loopback, but anything
  // answering 200 there — a leftover from a half-killed process tree, another
  // dev server — used to be accepted as the terminal, and the Terminal app
  // then talked to it. The banner is what scripts/terminal-server.mjs writes
  // for exactly this handshake.
  // Timed out, because reading the banner means reading a body from whatever
  // is on that port: something that answers 200 and then stalls would hold the
  // Terminal off for undici's five-minute default. Two seconds is generous for
  // loopback, and a timeout lands in the .catch() below, which starts ours.
  fetch(`http://127.0.0.1:${PORT}`, { signal: AbortSignal.timeout(2_000) })
    .then(async (res) => {
      if (res.ok && (await res.text()).includes(TERMINAL_SERVER_BANNER)) {
        console.log(`[instrumentation] Terminal server already running on port ${PORT}`)
        return
      }
      startServer()
    })
    .catch(() => {
      // Not running — start it
      startServer()
    })

  function scheduleRestart(reason: string, ranForMs: number) {
    // A child that ran for a while and then died is not a crash loop: the next
    // failure starts over at the floor.
    if (ranForMs >= CHILD_RESTART_MAX_MS) restartDelayMs = TERMINAL_RESTART_MIN_MS
    const delayMs = restartDelayMs
    restartDelayMs = Math.min(restartDelayMs * 2, CHILD_RESTART_MAX_MS)
    console.log(`[instrumentation] Terminal server ${reason}, restarting in ${delayMs / 1000}s...`)
    setTimeout(startServer, delayMs)
  }

  function startServer() {
    if (terminalStopping || generation !== terminalGeneration) return

    // Checked on every attempt, not once at boot: a box that rebooted while an
    // update was between `git reset --hard` and its rebuild has the file back
    // as soon as the sync lands, and a permanent absence then costs one line a
    // minute instead of a fork storm.
    if (!fs.existsSync(serverPath)) {
      console.error(`[instrumentation] Terminal server not started: ${serverPath} does not exist, so the Terminal app will not work. Restore it with 'sudo bash install.sh --step git_pull'; retrying meanwhile.`)
      // A minute between looks, and deliberately WITHOUT touching
      // restartDelayMs: a missing file is not a crash loop, so the child that
      // spawns once it returns must still get the 2 s floor if it then dies.
      setTimeout(startServer, TERMINAL_MISSING_FILE_RECHECK_MS)
      return
    }

    const startedAt = uptimeClockMs()
    // This same Node, running plain JS: nothing to resolve, download or
    // transpile, so a box with no internet starts its terminal like any other.
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, TERMINAL_WS_PORT: PORT },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    })
    terminalChild = child

    child.stdout?.on('data', (data: Buffer) => {
      const msg = data.toString().trim()
      if (msg) console.log(msg)
    })

    child.stderr?.on('data', (data: Buffer) => {
      const msg = data.toString().trim()
      if (msg) console.error(msg)
    })

    child.on('error', (err) => {
      console.error('[instrumentation] Failed to start terminal server:', err.message)
    })

    // 'close', not 'exit'. A child that could never be created — fork(2)
    // answering EAGAIN/ENOMEM on a Jetson that is booting llama.cpp and the
    // desktop at the same time — emits 'error' and 'close' and NEVER 'exit',
    // so an exit-only handler left the Terminal dead for the lifetime of the
    // web server with a single log line. 'close' fires for both endings, and
    // exactly once, so it needs no double-schedule guard.
    child.on('close', (code) => {
      if (terminalStopping || generation !== terminalGeneration) return
      // A child that never spawned reports -errno here, not an exit status, so
      // saying "exited (code=-2)" would send an operator hunting for a status
      // that does not exist. The 'error' handler above already logged why.
      const reason = child.pid === undefined ? 'could not start' : `exited (code=${code})`
      scheduleRestart(reason, uptimeClockMs() - startedAt)
    })

    console.log(`[instrumentation] Terminal server starting on port ${PORT} (pid=${child.pid})`)
  }
}

/**
 * What a {@link startLlamaCppServer} call actually did.
 *
 * The `skipped-*` outcomes exist because a silent no-op here used to be
 * indistinguishable from a successful start: the caller went straight on to
 * poll for a server that was never going to appear, and only found out 20
 * minutes later. Callers that *asked* for the runtime (the on-demand proxy)
 * treat any `skipped-*` as an immediate, explainable failure.
 */
export type LlamaCppStartStatus =
  | 'started'
  | 'skipped-disabled'
  | 'skipped-not-configured'

/**
 * Start llama.cpp, or report why it wasn't started.
 *
 * `alias` is the caller's explicit "I want this model, now" — used by the
 * on-demand proxy. A request that arrived through the llama.cpp proxy is
 * itself the authorization to start, so it does not get re-litigated against
 * OpenClaw's config file (see bootLlamaCppServer for why that check cannot
 * work on every SKU). Called with no alias — the boot-time auto-start — the
 * model is derived from configuration instead.
 */
export async function startLlamaCppServer(alias?: string): Promise<LlamaCppStartStatus> {
  llamaCppStopping = false
  registerCleanupHandlers()
  // Share an in-flight start only while it belongs to the CURRENT decision. A
  // boot begun before a stop is now certain to reject at its pre-spawn check,
  // so handing it to a caller who asked after the owner switched Local AI back
  // ON would answer them with a failure from a decision that is no longer
  // theirs — "stopped while it was starting", over a request to start.
  if (llamaCppStartPromise && llamaCppStartGeneration === llamaCppStopGeneration) {
    return await llamaCppStartPromise
  }

  const generation = llamaCppStopGeneration
  const startPromise = bootLlamaCppServer(alias).finally(() => {
    // Only if it is still ours: a superseded boot settling later must not clear
    // the promise that replaced it.
    if (llamaCppStartPromise === startPromise) llamaCppStartPromise = null
  })
  llamaCppStartPromise = startPromise
  llamaCppStartGeneration = generation
  return await startPromise
}

async function bootLlamaCppServer(requestedAlias?: string): Promise<LlamaCppStartStatus> {
  const stopGeneration = llamaCppStopGeneration
  const [{ getAll }, { readConfig }, llamaCpp, { getActiveHarness }, { externalEngineSelectedIn }] = await Promise.all([
    import('./lib/config-store'),
    import('./lib/openclaw-config'),
    import('./lib/llamacpp-server'),
    import('./lib/harness'),
    import('./lib/external-engine'),
  ])

  // The runtime sizes the window: Hermes refuses one under its floor
  // (HERMES_LLAMACPP_CONTEXT_WINDOW in lib/llamacpp.ts).
  const [config, state, harness] = await Promise.all([
    readConfig(),
    getAll().catch(() => ({} as Record<string, unknown>)),
    getActiveHarness(),
  ])
  // An external AI engine is the Local AI (TASK-2376): llama.cpp is not started
  // for chat on any path while it is selected — the proxy refuses first, this
  // is the floor under every other caller.
  if (externalEngineSelectedIn(state)) {
    console.log('[instrumentation] llama.cpp start skipped (an external AI engine is selected)')
    return 'skipped-disabled'
  }

  const hasExplicitLocalAiFlag = Object.prototype.hasOwnProperty.call(state, 'local_ai_configured')
  if (hasExplicitLocalAiFlag && state['local_ai_configured'] === false) {
    const primaryModel = config.agents?.defaults?.model?.primary?.trim()
    if (!primaryModel || !primaryModel.startsWith('llamacpp/')) {
      console.log('[instrumentation] llama.cpp auto-start skipped (Local AI explicitly disabled)')
      return 'skipped-disabled'
    }
  }

  // An explicit alias is the caller saying "start this one" — honour it.
  // Otherwise resolve it the same way the wake path does, so the two can never
  // disagree about which model this device is supposed to run.
  const alias = requestedAlias?.trim()
    || llamaCpp.getConfiguredLlamaCppModelAlias(config)
    || llamaCpp.getLocalAiConfigStoreAlias(state)
  if (!alias) {
    console.log('[instrumentation] llama.cpp auto-start skipped (no llama.cpp primary or local fallback configured)')
    return 'skipped-not-configured'
  }

  const spec = llamaCpp.getLlamaCppLaunchSpec(alias, harness)
  const runningModels = await llamaCpp.queryLlamaCppModels(spec.baseUrl)
  if (runningModels.includes(alias)) {
    console.log(`[instrumentation] llama.cpp already running for ${alias}`)
    return 'started'
  }

  const existingPid = await llamaCpp.readLlamaCppPid(spec.pidPath)
  if (existingPid && llamaCpp.isLlamaCppPidRunning(existingPid)) {
    console.log(`[instrumentation] llama.cpp already starting for ${alias} (pid=${existingPid})`)
    return 'started'
  }
  if (existingPid) {
    await llamaCpp.clearLlamaCppPid(spec.pidPath)
  }

  await llamaCpp.ensureLlamaCppRuntimeDir()

  // Last look before the point of no return, and deliberately with no `await`
  // between it and the spawn. Everything above this line yields, so a stop the
  // owner asked for can land anywhere in it; the timer cancellation in
  // endLlamaCppSupervision cannot reach a start that is already running.
  if (stopGeneration !== llamaCppStopGeneration) {
    throw new Error('llama.cpp was stopped while it was starting')
  }

  const env = {
    ...process.env,
    HOME: process.env.CLAWBOX_HOME_DIR || process.env.HOME || '/home/clawbox',
    LLAMACPP_PID_PATH: spec.pidPath,
  }
  // Without the web server's network capabilities where it holds them (the
  // Jetson unit) and, on such a start, without the web server's own settings
  // (launch.env); synchronous, so the check above still has no await between
  // it and the spawn. setpriv execs bash in place, the launcher writes its own
  // pid ($$) and ends `exec llama-server`, so child.pid below stays the
  // server's pid, which stopLlamaCppServer signals.
  const launch = withCapabilityDrop(
    'bash',
    [
      spec.scriptPath,
      spec.modelDir,
      spec.hfRepo,
      spec.hfFile,
      alias,
      spec.host,
      `${spec.port}`,
      spec.logPath,
      spec.binPath,
      spec.hfBinPath,
      `${spec.contextWindow}`,
    ],
    { label: 'the local chat server', env },
  )
  const child = spawn(launch.bin, launch.argv, {
    cwd: process.env.CLAWBOX_HOME_DIR || process.env.HOME || '/home/clawbox',
    detached: false,
    stdio: 'ignore',
    env: launch.env,
  })

  // Attached BEFORE the pid check below, because a spawn that failed emits
  // 'error' asynchronously and an 'error' event with no listener is an uncaught
  // exception: a child that merely could not be created (fork(2) answering
  // EAGAIN while the box boots) took the whole web server down with it. The
  // failure itself is still reported to the caller, by the pid check.
  child.on('error', (err) => {
    console.error('[instrumentation] llama.cpp failed to start:', err instanceof Error ? err.message : err)
  })

  if (!child.pid) {
    throw new Error('Failed to start llama.cpp')
  }

  llamaCppChild = child
  // A retry armed by an earlier death is stale the moment a child is running
  // again — its job is done, by this. Deliberately NOT through
  // endLlamaCppSupervision: that resets the backoff, and this is the crash
  // loop's own restart path, so resetting here would flatten 5→60 s back to a
  // flat 5 s, which is the defect this file was rewritten for.
  cancelPendingLlamaCppRestart()
  const startedAt = uptimeClockMs()
  await llamaCpp.writeLlamaCppPid(child.pid, spec.pidPath)
  console.log(`[instrumentation] llama.cpp auto-starting ${alias} (pid=${child.pid})`)

  // 'exit', not 'close' — the opposite of the terminal server above, because
  // the two children are supervised for different reasons. The terminal server
  // has nobody to report to, so it must also recover a child that never
  // spawned, and only 'close' is delivered for that. This one is demand-started
  // by ensureLocalAiReady, which awaits it: a spawn that failed is reported to
  // that caller by the pid check above, so there is no supervision to restore
  // and a retry behind the caller's back would be new behaviour. (The one
  // exception is the retry below, which is fire-and-forget — a respawn that
  // cannot spawn ends the chain, and the next proxied request starts it again.)
  // Past that check the child really exists, and 'exit' is guaranteed for it —
  // one listener, one retry per death, no double-schedule guard needed.
  child.on('exit', (code) => {
    void (async () => {
      try {
        if (llamaCppChild === child) {
          llamaCppChild = null
        }
        // Only if the file still records THIS child. There is a single shared
        // pid path (LLAMACPP_PID_PATH — it is not per-alias), so a child that
        // took its time dying would otherwise unlink the record of the
        // replacement that had already started, leaving a running server that
        // nothing can identify or stop by pid. The generation check below does
        // not cover this on its own: a plain `ensureLocalAiReady` can start the
        // replacement with no stop in between.
        if (await llamaCpp.readLlamaCppPid(spec.pidPath) === child.pid) {
          await llamaCpp.clearLlamaCppPid(spec.pidPath)
        }
        // The generation, not just the flag: that `await` above is long enough
        // for a stop to arrive AND a fresh start to clear `llamaCppStopping`
        // again, and this handler would then arm a retry for the child that was
        // deliberately stopped — a second chain, for an old alias, racing the
        // start that just replaced it. The generation is the one thing a later
        // start cannot un-say.
        if (llamaCppStopping || stopGeneration !== llamaCppStopGeneration) return

        // Same backoff as the terminal server, and for the same reason: this
        // retry was flat 5 s with no cap, so a start script that can never
        // succeed — no internet to fetch the GGUF on a freshly flashed box, a
        // model file deleted, a full disk — re-forked bash and a download every
        // five seconds for ever.
        if (uptimeClockMs() - startedAt >= CHILD_RESTART_MAX_MS) llamaCppRestartDelayMs = LLAMACPP_RESTART_MIN_MS
        const delayMs = llamaCppRestartDelayMs
        llamaCppRestartDelayMs = Math.min(llamaCppRestartDelayMs * 2, CHILD_RESTART_MAX_MS)
        console.log(`[instrumentation] llama.cpp exited (code=${code}), retrying in ${delayMs / 1000}s...`)
        const timer = setTimeout(() => {
          // Only clear the slot if it still points at THIS timer. More than one
          // retry can be pending — two children can be alive at once, and the
          // second death overwrites the handle — so nulling it unconditionally
          // would orphan the newer one in turn.
          if (llamaCppRestartTimer === timer) llamaCppRestartTimer = null
          // The generation this retry was armed under, re-read at the moment it
          // fires. A retry orphaned by a later death is not reachable through
          // the handle any more, and it cannot be caught downstream either:
          // startLlamaCppServer clears `llamaCppStopping` as its first act and
          // the boot it starts captures the POST-stop generation. This callback
          // is the last place the owner's "off" can still be honoured.
          if (llamaCppStopping || stopGeneration !== llamaCppStopGeneration) return
          // Restart the SAME alias. Re-deriving it would send the crash-restart
          // back through the configuration gate, which on a Hermes device is a
          // different question from "what was just running".
          void startLlamaCppServer(alias).catch((err) => {
            console.error('[instrumentation] Failed to restart llama.cpp:', err instanceof Error ? err.message : err)
          })
        }, delayMs)
        llamaCppRestartTimer = timer
      } catch (err) {
        console.error('[instrumentation] llama.cpp exit handling failed:', err instanceof Error ? err.message : err)
      }
    })()
  })

  // One last look before reporting success. `writeLlamaCppPid` above is an
  // await, and a stop landing inside it kills the child correctly — but this
  // function would otherwise run on and tell its caller 'started' about a child
  // that is already dead.
  if (stopGeneration !== llamaCppStopGeneration) {
    throw new Error('llama.cpp was stopped while it was starting')
  }

  return 'started'
}

export async function stopLlamaCppServer() {
  llamaCppStopping = true
  endLlamaCppSupervision()

  const llamaCpp = await import('./lib/llamacpp-server')
  const spec = llamaCpp.getLlamaCppLaunchSpec()
  const knownPid = llamaCppChild?.pid
  const pid = knownPid ?? await llamaCpp.readLlamaCppPid(spec.pidPath)

  if (!pid) {
    llamaCppChild = null
    await llamaCpp.clearLlamaCppPid(spec.pidPath)
    return
  }

  try {
    process.kill(pid, 'SIGTERM')
  } catch {}

  await new Promise((resolve) => setTimeout(resolve, 1500))

  try {
    process.kill(pid, 0)
    process.kill(pid, 'SIGKILL')
  } catch {}

  if (llamaCppChild?.pid === pid) {
    llamaCppChild = null
  }

  // Only if the shared file still records the pid this stop signalled: a wake
  // that started during the wait above has written its own (TASK-3660).
  if (await llamaCpp.readLlamaCppPid(spec.pidPath) === pid) {
    await llamaCpp.clearLlamaCppPid(spec.pidPath)
  }
}
