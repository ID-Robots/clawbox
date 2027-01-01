/**
 * Next.js instrumentation hook — runs once when the server starts.
 * Delegates to instrumentation-node.ts which is loaded via require()
 * to avoid Edge Runtime static analysis warnings.
 */

/**
 * The boot-time repairs of openclaw.json, one after the other.
 *
 * WHY IN SEQUENCE. Each repair is its own read-modify-write of the same file
 * through the same `.tmp` path. Run together they each read the original,
 * each write their own change, and whichever renames last wins — the other
 * repair is silently undone until the next boot, and two writers on one temp
 * path can rename a half-written file into place. Awaiting the first before
 * starting the second is the whole fix; nothing here is on the request path,
 * so the extra few milliseconds cost nobody anything.
 *
 * Each repair keeps its own error handling: one that fails must not stop the
 * other, and neither may stop the box booting. The gateway restarts once if
 * either of them wrote anything. A separate function, with the repairs handed
 * in, so the sequencing can be pinned by a test without `require()`-ing the
 * real config module into it.
 */
export async function repairOpenclawConfig(repairs: {
  ensureLocalAiProxyUrls: () => Promise<boolean>
  ensureMicrosoftTtsExcluded: () => Promise<boolean>
  /** Seeds `tts.auto` for the spoken-replies switch on a box that predates it. */
  ensureVoiceAutoReplyMode?: () => Promise<boolean>
  /** Points the gateway's browser tool at the box's one browser (src/lib/shared-browser.ts). */
  ensureSharedBrowserProfile?: () => Promise<boolean>
  restartGateway: (options?: { awaitReady?: boolean }) => Promise<void>
  /**
   * Lets a gateway still starting finish first (`waitForGatewayStartBeforeStop`):
   * a repair's write is held until the core says `started`, so the restart
   * after it lands just before the channel providers start, by construction.
   */
  letGatewayFinishStarting?: () => Promise<unknown>
}): Promise<void> {
  const steps: Array<[label: string, run: () => Promise<boolean>]> = [
    ['migrate Local AI proxy URLs', repairs.ensureLocalAiProxyUrls],
    ['exclude Microsoft TTS', repairs.ensureMicrosoftTtsExcluded],
  ]
  if (repairs.ensureVoiceAutoReplyMode) steps.push(['seed the spoken-replies mode', repairs.ensureVoiceAutoReplyMode])
  if (repairs.ensureSharedBrowserProfile) steps.push(['share the desktop browser with the assistant', repairs.ensureSharedBrowserProfile])
  let changed = false
  for (const [label, run] of steps) {
    try {
      if (await runOnceMoreIfMovedWhileHeld(run)) changed = true
    } catch (err) {
      console.error(`[instrumentation] Failed to ${label}:`, err instanceof Error ? err.message : err)
    }
  }
  if (!changed) return
  try {
    // The START wait is spent on purpose: the repair's write was held until
    // the core said `started`, so a restart now would land just before its
    // channel providers start and wait out the unit's whole stop timeout. It
    // leaves the memory-probe gate alone, which reads the persisted
    // continuation flag rather than this promise.
    await repairs.letGatewayFinishStarting?.()
    // No readiness wait after the restart: nothing here reads the answer, and
    // this promise gates `armUpdateContinuation`, which resumes a half-finished
    // update; spending the restart budget would buy no information.
    await repairs.restartGateway({ awaitReady: false })
  } catch (err) {
    console.error('[instrumentation] Gateway restart after config repair failed:', err instanceof Error ? err.message : err)
  }
}

/**
 * A repair reads openclaw.json at boot while the gateway's pre-start runs, and
 * its write is held until the gateway is up (`@/lib/gateway-start-guard`). The
 * pre-start's own passes rewrite the file meanwhile, so the held snapshot is
 * refused (`config_changed_while_held`, by code: the class is not loaded here).
 * Run once more, the repair reads the file as it is now, beside a gateway that
 * no longer holds it.
 */
async function runOnceMoreIfMovedWhileHeld(run: () => Promise<boolean>): Promise<boolean> {
  try {
    return await run()
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'config_changed_while_held') throw err
    return run()
  }
}

/**
 * Ask the updater, once the boot rush has passed, whether an update is waiting
 * for its second half.
 *
 * WHY. An update restarts ClawBox (or reboots the box) halfway through: the system fixups, the
 * Hermes re-provisioning and the build-identity check run AFTER the restart,
 * and `checkContinuation()` is what starts them. Its only caller was the
 * update status route, so the second half waited for somebody to open the
 * Update page — both test boxes sat at "running" for six and a half hours and
 * then bounced the gateway and the dashboard the moment a page was opened
 * (2026-09-01). Nothing an update does should depend on being watched.
 *
 * The status route keeps its call as the fallback. The two never collide: the
 * check is single-flight, so a poll that lands on the boot hook's read joins
 * it and gets the same answer instead of resuming a second time.
 *
 * Waits for the boot-time config repair first. That repair restarts the
 * gateway when it changed something, and the resumed update's first act is to
 * mask and stop the gateway for post_update: started together, the restart
 * either fails against the mask (a spurious boot error) or the stop lands on
 * the gateway's pre-start halfway through. Whether the repair succeeded or
 * not is beside the point — only that it is over.
 *
 * Never awaited and never allowed to throw: clawbox-setup.service is
 * Restart=always, so an unhandled rejection here is a crash loop, not a
 * missed step. Unref'd, so an exiting server does not wait on it. A plain
 * function with the check handed in, so a test can drive it with fake timers
 * without `require()`-ing the real updater.
 */
export function armUpdateContinuation(
  checkContinuation: () => Promise<boolean>,
  options: { afterConfigRepair?: Promise<unknown>; delayMs?: number } = {},
): NodeJS.Timeout {
  const { afterConfigRepair = Promise.resolve(), delayMs = 5_000 } = options
  const timer = setTimeout(async () => {
    try {
      await afterConfigRepair.catch(() => undefined)
      if (await checkContinuation()) console.log('[Updater] continuation resumed at boot')
    } catch (err) {
      console.error('[Updater] continuation at boot failed:', err instanceof Error ? err.message : err)
    }
  }, delayMs)
  timer.unref()
  return timer
}

/**
 * Warm the memory-status cache once the boot rush has passed — unless an
 * update owns the box.
 *
 * WHY THE GATE. The probe boots a whole OpenClaw process against the v2
 * SQLite store, and the resumed second half of an update (armed above) runs
 * post_update against that same store with the gateway masked and stopped
 * precisely so it has ONE writer. With the continuation resumed at boot the
 * probe would land inside that window on every first boot after an update:
 * "database is locked", and post_update's fixups — non-fatal by design —
 * silently skipped. An update in flight means no warm; the first reader pays
 * the probe instead, as it always did. A gate that cannot be read is treated
 * the same way: better one slow Settings open than a second writer.
 */
export function armMemoryStatusWarm(deps: {
  warm: () => Promise<void>
  updateInFlight: () => Promise<boolean>
  delayMs?: number
}): NodeJS.Timeout {
  const { warm, updateInFlight, delayMs = 45_000 } = deps
  const timer = setTimeout(async () => {
    try {
      if (await updateInFlight()) return
      await warm()
    } catch {
      /* the first reader retries */
    }
  }, delayMs)
  timer.unref()
  return timer
}

/**
 * Seed the process zone from the zone the box has already applied, so the two
 * "device-local" schedulers arm in it from the first boot on.
 *
 * WHY. `POST /setup-api/system/timezone` applies a change to the RUNNING web
 * server (applyProcessTimeZone), but a server that starts takes its zone from
 * the OS once and keeps it. On a healthy boot that is already the owner's
 * zone and this is a no-op; it earns its place when the server comes up
 * BEFORE the OS leg has landed — an update restarting the web server while
 * the `set_timezone` root step is still queued, a zone changed while the
 * server was down — because otherwise the first schedule armed at boot is in
 * the wrong zone and stays there until the next change. Only a zone the store
 * records as APPLIED (`timezone_applied` equal to `timezone`, exactly the
 * route's own reading): a stored zone whose apply failed is what the marker
 * exists to say, and seeding it would put the schedulers three hours from the
 * `date` the Terminal shows. Answers the zone seeded, or null.
 *
 * Handed its readers so a test can drive it without `require()`-ing the real
 * config store; the wiring into `register()` is pinned by reading the boot
 * file, as the other hooks are.
 */
export async function seedProcessTimeZone(deps: {
  get: (key: string) => Promise<unknown>
  apply: (tz: unknown) => string | null
  keys: { stored: string; applied: string }
}): Promise<string | null> {
  const [stored, applied] = await Promise.all([deps.get(deps.keys.stored), deps.get(deps.keys.applied)])
  if (typeof stored !== 'string' || !stored || applied !== stored) return null
  return deps.apply(stored)
}

/**
 * The one-browser profile migration with this box's readers
 * (src/lib/shared-browser.ts has the rule; this only hands it the box).
 */
function sharedBrowserMigration(set: (key: string, value: unknown) => Promise<void>) {
  // `register()` is the only caller and has returned already on Edge; this
  // repeats it so the Edge bundle sees the requires below as unreachable and
  // stops tracing the Node-only modules they load.
  if (process.env.NEXT_RUNTIME === 'edge') return undefined as never
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { agentProfileMigration, PROFILE_MIGRATION_KEY } = require('./lib/shared-browser')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { desktopBrowserVersion, releaseBrowserProfile } = require('./lib/shared-browser-runtime')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { readDesktopBrowserConfig } = require('./lib/desktop-browser-config')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { OPENCLAW_HOME } = require('./lib/openclaw-config')
  return agentProfileMigration({
    readDesktop: () => readDesktopBrowserConfig(),
    openclawHome: OPENCLAW_HOME,
    releaseProfile: releaseBrowserProfile,
    desktopBrowserVersion,
    record: (value: unknown) => set(PROFILE_MIGRATION_KEY, value),
  })
}

/**
 * Next.js calls this once per server start, in both runtimes. Everything
 * below is Node-only and loaded through `require()` so the Edge bundle never
 * sees it; each hook fails on its own and none of them may stop the boot.
 */
export async function register() {
  if (typeof process === 'undefined' || process.env.NEXT_RUNTIME === 'edge') return
  // A second server on the same data/ — a `next dev` live-edit session beside
  // the running clawbox-setup — must not run the boot jobs too: it would
  // reconcile and reattach the coding runs, resume their PR watches, start a
  // second email-approval poller and both schedulers, and
  // repair openclaw.json (restarting the gateway) against the same files the
  // real server owns. It serves pages and routes; the real server keeps the jobs.
  if (process.env.CLAWBOX_SKIP_BOOT_JOBS === '1') {
    console.log('[instrumentation] CLAWBOX_SKIP_BOOT_JOBS=1: serving only, boot jobs left to the main server')
    return
  }

  // Dynamic require avoids Next.js Edge Runtime static analysis of Node.js APIs
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { startTerminalServer } = require('./instrumentation-node')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ensureLocalAiProxyUrls, ensureMicrosoftTtsExcluded, restartGateway } = require('./lib/openclaw-config')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ensureVoiceAutoReplyMode } = require('./lib/voice-reply')
  startTerminalServer()
  try {
    // The factory git identity the golden flash image ships in the clawbox
    // user's own ~/.gitconfig (`yalexx <yanko@idrobots.com>`). Left there, git
    // layers it under every project that has no identity of its own and the
    // coding agent's first commit on a freshly flashed box is authored as a
    // member of staff — see src/lib/coding-git-factory-identity.ts.
    //
    // HERE, and AWAITED, for one reason: Next awaits `register()` before this
    // server answers its first request, and the coding agent lives in this
    // server — so there is no run, and no commit, that can reach git before the
    // value is gone. It is two `git config` reads on a box that is already
    // clean, which is every boot after the first. It runs on every update too,
    // because an update restarts clawbox-setup.service.
    //
    // Never rejects — see its own docblock — and wrapped anyway: a box must
    // boot whatever git says, and the next boot tries again.
    //
    // ONLY on the device's own account. This hook runs under `bun run dev` on a
    // developer's laptop as well, and the job removes keys from whatever
    // ~/.gitconfig it is pointed at — so ungated it would silently delete a
    // developer's own git identity, and the identity it matches belongs to the
    // person most likely to be running it, at every restart.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { CLAWBOX_ACCOUNT_HOME, clearFactoryGitIdentity } = require('./lib/coding-git-factory-identity')
    if (process.env.HOME === CLAWBOX_ACCOUNT_HOME) await clearFactoryGitIdentity()
    else console.log(`[instrumentation] Not the ${CLAWBOX_ACCOUNT_HOME} account: leaving the global git identity alone`)
  } catch (err) {
    console.error('[instrumentation] Could not clear the factory git identity:', err instanceof Error ? err.message : err)
  }
  // One-time repairs of openclaw.json, in sequence — see repairOpenclawConfig
  // for why they must not run together. Never awaited: boot goes on. Never
  // rejects: every step inside catches for itself.
  //
  // The browser repair, the profile migration and the keeper further down are
  // for the DEVICE's own account only, like the git identity above: under
  // `bun run dev` on a developer's machine they would rewrite that person's
  // gateway config, copy their browser profile and close a headless browser
  // of theirs that happened to sit on the port.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const onDeviceAccount = process.env.HOME === require('./lib/coding-git-factory-identity').CLAWBOX_ACCOUNT_HOME
  let ensureSharedBrowserProfile: (() => Promise<boolean>) | undefined
  if (onDeviceAccount) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const shared = require('./lib/shared-browser')
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { readConfig, writeConfig, openclawIsAbsent } = require('./lib/openclaw-config')
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { readDesktopBrowserConfig } = require('./lib/desktop-browser-config')
      ensureSharedBrowserProfile = () => shared.ensureSharedBrowserProfile({
        readConfig,
        writeConfig,
        readDesktop: () => readDesktopBrowserConfig(),
        gatewayAbsent: openclawIsAbsent,
      })
    } catch (err) {
      console.error('[instrumentation] Could not load the shared-browser repair:', err instanceof Error ? err.message : err)
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { waitForGatewayStartBeforeStop } = require('./lib/gateway-start-guard')
  const configRepaired = repairOpenclawConfig({
    ensureLocalAiProxyUrls, ensureMicrosoftTtsExcluded, ensureVoiceAutoReplyMode, ensureSharedBrowserProfile, restartGateway,
    letGatewayFinishStarting: () => waitForGatewayStartBeforeStop(),
  })
  try {
    // An update that rebooted the box still has its second half to run. Ask
    // here, so it starts whether or not anyone opens the Update page — see
    // armUpdateContinuation, including why it waits for the repair above.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { checkContinuation } = require('./lib/updater')
    armUpdateContinuation(checkContinuation, { afterConfigRepair: configRepaired })
  } catch (err) {
    console.error('[instrumentation] Could not arm the update continuation:', err instanceof Error ? err.message : err)
  }
  try {
    // The process zone, BEFORE either scheduler below arms: they compute their
    // "device-local" hour with `setHours` in whatever zone this process has
    // when they run, and a zone seeded after them would be a slot armed in
    // the old one. AWAITED for that reason alone — one mtime-cached JSON read
    // — and the one hook here that is; see seedProcessTimeZone for why only an
    // APPLIED zone is taken.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { TIMEZONE_APPLIED_KEY, TIMEZONE_STORE_KEY, applyProcessTimeZone } = require('./lib/timezone')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { get } = require('./lib/config-store')
    const seeded = await seedProcessTimeZone({
      get,
      apply: applyProcessTimeZone,
      keys: { stored: TIMEZONE_STORE_KEY, applied: TIMEZONE_APPLIED_KEY },
    })
    if (seeded) console.log(`[instrumentation] Process timezone seeded from the applied zone: ${seeded}`)
  } catch (err) {
    console.error('[instrumentation] Could not seed the process timezone:', err instanceof Error ? err.message : err)
  }
  try {
    // The one-shot migrations, on the first boot that carries each of them —
    // see src/lib/boot-migrations.ts for why the marker is a list of ids.
    // AWAITED, and early: these are repairs of stored state that the readers
    // below (and the routes this server is about to answer) take as given, and
    // a migration landing after a reader has already answered is the shape
    // that leaves a box reporting one thing and doing another. It is one
    // config read on a box that is up to date, which is every boot but one.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { runBootMigrations, dropRemovedConsentMigration, dropRemovedProjectsMigration, openclawWallpaperDefaultMigration, hermesWallpaperDefaultMigration, legacyWebappStorageMigration, clawboxAiOneModelMigration } = require('./lib/boot-migrations')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { EXPLICIT_MODEL_PICKS_KEY } = require('./lib/explicit-model-pick')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { migrateLegacyWebappStorage } = require('./lib/webapp-legacy-storage-migration')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DATA_DIR, get, set } = require('./lib/config-store')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getActiveHarnessSource } = require('./lib/harness')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fsp = require('fs').promises
    // Node's path module through src/lib/runtime-path.ts, never directly: see there.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { default: nodePath } = require('./lib/runtime-path')
    const removeDataFile = async (name: string): Promise<boolean> => {
      // `force` would answer "removed" for a file that was never there, and
      // the answer is what decides whether the boot log says anything.
      try {
        await fsp.unlink(nodePath.join(DATA_DIR, name))
        return true
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false
        throw err
      }
    }
    // Which edition this device is, in the shape `/setup-api/harness/active`
    // hands the browser — `activeKnown` is that route's own inverted
    // `defaulted`, so the two wallpaper migrations below apply the very rule
    // (`brandingHarness`) the desktop paints by.
    //
    // ASKED ONCE for the whole boot, and the promise shared: `install.sh`
    // truncates and rewrites the edition lock during an update, so two reads a
    // moment apart can disagree, and two migrations that disagree about which
    // box this is would each act on half an answer. One answer, both migrations
    // — and if it cannot be had, both defer together and the next boot asks.
    let harnessAnswer: Promise<{ active: string; activeKnown: boolean }> | null = null
    const harness = () => {
      if (!harnessAnswer) {
        harnessAnswer = getActiveHarnessSource().then(
          ({ active, defaulted }: { active: string; defaulted: boolean }) => ({ active, activeKnown: !defaulted }),
        )
      }
      return harnessAnswer
    }
    const ran = await runBootMigrations(
      [
        dropRemovedConsentMigration({ set, removeFile: removeDataFile }),
        // The removed Projects app's pinned folders and backup records: the
        // keys only — the folders, their git history and GitHub copies stay.
        dropRemovedProjectsMigration({ get, set }),
        // The v4 wallpaper defaults. A box updated before its edition's own
        // brand landed still holds the picture it opened on back then, and
        // nothing but an owner opening Settings would ever move it.
        openclawWallpaperDefaultMigration({ get, set, harness }),
        hermesWallpaperDefaultMigration({ get, set, harness }),
        // Before any webapp is served: the record it writes is what lets the
        // webapps route put the legacy-storage layer in front of an old app.
        legacyWebappStorageMigration({ migrate: () => migrateLegacyWebappStorage() }),
        // ClawBox AI is one model (TASK-2261): the owner's remembered pick and
        // Hermes' config.yaml move off the retired ids. openclaw.json is moved
        // by scripts/gateway-pre-start.sh on every gateway start.
        clawboxAiOneModelMigration({
          get,
          set,
          picksKey: EXPLICIT_MODEL_PICKS_KEY,
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          migrateHermes: () => require('./lib/hermes-clawai').migrateRetiredClawaiModelsInHermes(),
        }),
        // One browser profile for the owner and the assistant. BEFORE the
        // keeper below starts the browser: which profile survives depends on
        // whether the desktop one exists yet, and starting the browser is
        // what creates it.
        ...(onDeviceAccount ? [sharedBrowserMigration(set)] : []),
      ],
      { get, set },
    )
    if (ran.length > 0) console.log(`[instrumentation] Ran ${ran.length} one-shot migration(s): ${ran.join(', ')}`)
  } catch (err) {
    console.error('[instrumentation] Could not run the one-shot migrations:', err instanceof Error ? err.message : err)
  }
  try {
    // A box whose Local-only mode was switched on before the mode set the cloud
    // AI lock gets it here (TASK-4000). AWAITED: a page this server answers must
    // not send speech to the cloud first. Hermes' own switch always set it.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { gatewayIsAbsent } = require('./lib/openclaw-config')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { settleLocalOnlyLock } = require('./lib/ai-cloud-lock')
    if (!gatewayIsAbsent()) await settleLocalOnlyLock()
  } catch (err) {
    console.error('[instrumentation] Could not set the cloud AI lock for Local-only mode:', err instanceof Error ? err.message : err)
  }
  try {
    // Can ClawBox AI's model still look at a picture? (TASK-2261) Upstream can
    // take vision away from Flash, so a Hermes box asks at every start and
    // moves `auxiliary.vision` to Flash, the fallback, or nothing. NOT awaited:
    // it is a network round trip, and nothing on the box waits for it. The
    // OpenClaw side is asked by scripts/gateway-pre-start.sh at gateway start.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { refreshClawaiVisionOnHermes } = require('./lib/hermes-clawai')
    void refreshClawaiVisionOnHermes()
  } catch (err) {
    console.error('[instrumentation] Could not start the ClawBox AI vision check:', err instanceof Error ? err.message : err)
  }
  if (onDeviceAccount) {
    try {
      // The owner's project folder, real on disk from the first boot and from
      // the first boot after a factory reset (which empties config.json): the
      // ~/Projects default when the owner never chose a folder
      // (src/lib/project-folder.ts). A folder they chose is never touched.
      // Every boot, not a one-shot: it is one config read and an mkdir that is
      // a no-op once the folder is there.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { chosenProjectFolderFrom, ensureDefaultProjectFolder, PROJECT_FOLDER_CONFIG_KEY } = require('./lib/project-folder')
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { get } = require('./lib/config-store')
      if (!chosenProjectFolderFrom(await get(PROJECT_FOLDER_CONFIG_KEY))) await ensureDefaultProjectFolder()
    } catch (err) {
      console.error('[instrumentation] Could not make the default project folder:', err instanceof Error ? err.message : err)
    }
  }
  if (onDeviceAccount) {
    try {
      // Google Chrome as a NEW box's browser (TASK-3481), decided once per box
      // — a box already set up keeps its own; see src/lib/browser-default.ts.
      // AWAITED, before the keeper below first starts the browser, so a new
      // box's first browser is already Chrome: a config read and `chrome
      // --version`. An install it has to start is not awaited: boot goes on.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { runBrowserDefaultJob } = require('./lib/browser-default')
      await runBrowserDefaultJob('boot')
    } catch (err) {
      console.error('[instrumentation] Could not settle the default browser:', err instanceof Error ? err.message : err)
    }
  }
  if (onDeviceAccount) {
    try {
      // The box's one browser, kept up: the gateway attaches to it and never
      // starts one, so a reboot or a closed window ends here. After the
      // migration above, which decides the profile it starts on.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { startSharedBrowserKeeper } = require('./lib/shared-browser')
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { sharedBrowserKeeperDeps } = require('./lib/shared-browser-runtime')
      startSharedBrowserKeeper(sharedBrowserKeeperDeps())
    } catch (err) {
      console.error('[instrumentation] Could not start the shared-browser keeper:', err instanceof Error ? err.message : err)
    }
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const clawkeepScheduler = require('./lib/clawkeep-scheduler')
    void clawkeepScheduler.start().catch((err: unknown) => {
      console.error('[instrumentation] ClawKeep scheduler boot failed:', err instanceof Error ? err.message : err)
    })
  } catch (err) {
    // The scheduler is opt-in — if its module fails to load (missing deps,
    // syntax error in dev), the rest of the app must still boot.
    console.error('[instrumentation] Could not load ClawKeep scheduler:', err instanceof Error ? err.message : err)
  }
  try {
    // What the assistant rang about before a restart may still be due in the owner's chat.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./lib/call/ring').armRingsLeftBehind()
  } catch (err) {
    console.error('[instrumentation] Could not look for calls left behind:', err instanceof Error ? err.message : err)
  }
  try {
    // Old chat transcripts. Age is the only thing left to bound here -- the
    // per-conversation caps already decide how big any ONE of them gets, so
    // what accumulates is stale ones. Boot is the right moment because these
    // are the customer's own words: the sweep should run even on a box nobody
    // has opened the chat on since the last update.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { sweepTranscripts } = require('./lib/harness/transcript-store')
    void sweepTranscripts()
      .then((removed: number) => {
        if (removed > 0) console.log(`[instrumentation] Swept ${removed} stale chat transcript(s)`)
      })
      .catch((err: unknown) => {
        console.error('[instrumentation] Chat transcript sweep failed:', err instanceof Error ? err.message : err)
      })
  } catch (err) {
    console.error('[instrumentation] Could not load the chat transcript sweep:', err instanceof Error ? err.message : err)
  }
  try {
    // Coding runs the previous web server was still babysitting died with it
    // (systemd kills the whole cgroup on restart). Settle them now so the
    // agent's next status question is not answered with "still running".
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const codingAgent = require('./lib/coding-agent')
    // The teams the restart interrupted are CLAIMED first, synchronously,
    // before anything below awaits: until they are picked back up, a read of
    // one from the app's poll must not settle it failed. Its own try: a team
    // that cannot be claimed must not stop the runs being reconciled.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./lib/coding-team').claimOrphanedTeams()
    } catch (err) {
      console.error('[instrumentation] Could not claim the interrupted coding teams:', err instanceof Error ? err.message : err)
    }
    // Asynchronous since runs got scopes of their own: a run may have SURVIVED
    // this restart, and only systemd can say which did. Chained rather than
    // raced with the watches below, which read the records this settles.
    codingAgent
      .reconcileAfterRestart()
      .then((stale: number) => {
        if (stale > 0) console.log(`[instrumentation] ${stale} coding run(s) left running by the previous server were marked failed`)
      })
      .catch((err: unknown) => {
        console.error('[instrumentation] Could not reconcile coding runs:', err instanceof Error ? err.message : err)
      })
      .finally(() => {
        // Pull requests left pending by the restart. Same reason the approval
        // poller is restarted below: nothing else polls them, so without this a
        // run shows "waiting for checks" forever and is never merged. The
        // watcher takes everything it decides on — the review verdict included —
        // from the run record, so what it resumes with is what the previous
        // server knew.
        //
        // AFTER the reconciliation, which settles and reattaches the records
        // this reads — and on its FAILED path too, in a `finally`: one boot step
        // that throws must not take an unrelated one with it.
        try {
          codingAgent.resumePullRequestWatches()
        } catch (err) {
          console.error('[instrumentation] Could not resume the pull request watches:', err instanceof Error ? err.message : err)
        }
        // Inbox entries nobody can act on any more close now (what the
        // previous version left open too), and a slow look at pull requests
        // merged by hand keeps them closing.
        try {
          codingAgent.watchStaleDecisions()
        } catch (err) {
          console.error('[instrumentation] Could not start the stale inbox entry sweep:', err instanceof Error ? err.message : err)
        }
        // The Anthropic account pool (TASK-902): its first read migrates a
        // legacy key into the secret store and arms the limit-reset wake, and
        // a run left waiting for a reset that passed while the box was down is
        // resumed now. AFTER the reconciliation, which settles the records it
        // reads. Its own catch, like its siblings.
        codingAgent.armAnthropicAccounts().catch((err: unknown) => {
          console.error('[instrumentation] Could not arm the Anthropic account pool:', err instanceof Error ? err.message : err)
        })
        // A ChatGPT sign-in made in Settings → Providers before TASK-3850
        // serves coding runs too, decided once (adoptSharedChatGPTSignIn).
        // The device's own account only, like the repairs above: it runs the
        // credential mirror, which writes ~/.codex. Never rejects.
        if (onDeviceAccount) void codingAgent.adoptSharedChatGPTSignIn()
        // The run queue and the team queue are on disk: what waited when the
        // last server went starts now, in its turn, once the reconciliation
        // has said which runs still hold a slot. Own catches, like the rest.
        codingAgent.pumpRunQueue().catch((err: unknown) => {
          console.error('[instrumentation] Could not start the queued coding runs:', err instanceof Error ? err.message : err)
        })
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const codingTeam = require('./lib/coding-team')
          // The team the restart interrupted is PICKED BACK UP where it was:
          // its member runs that survived in their scopes were reattached
          // above, and the team goes on with them — merging and reviewing
          // what they finish, working the rest of its plan — rather than
          // failing while they finish with nobody to take their work back.
          // Any other interrupted board is closed with its branches named.
          // Chained before the queue pump: the team holds the box.
          codingTeam
            .resumeOrphanedTeams()
            .then((resumed: number) => {
              if (resumed > 0) console.log(`[instrumentation] ${resumed} coding team(s) the previous server was running were picked back up`)
            })
            .catch((err: unknown) => {
              console.error('[instrumentation] Could not pick up the interrupted coding teams:', err instanceof Error ? err.message : err)
            })
            .finally(() => {
              codingTeam.startNextQueuedTeam().catch((err: unknown) => {
                console.error('[instrumentation] Could not start the queued coding team:', err instanceof Error ? err.message : err)
              })
            })
        } catch (err) {
          console.error('[instrumentation] Could not start the queued coding team:', err instanceof Error ? err.message : err)
        }
      })
  } catch (err) {
    console.error('[instrumentation] Could not reconcile coding runs:', err instanceof Error ? err.message : err)
  }
  try {
    // The folder janitor (src/lib/coding-folder-janitor.ts): the worktrees
    // and project copies runs and agents left behind, removed once nothing
    // can still need them — daily, and a little after a run settles. It
    // replaces the weekly worktree sweep, which forced dirty trees away; the
    // owner's switch and retention are in the Coding Agent settings.
    //
    // A boot hook rather than a cron entry for the reason the memory schedule
    // is one: a timer rebuilt at every boot cannot be duplicated or orphaned
    // by an update. The module keeps the last pass's date on disk, so a
    // restart neither skips a day nor runs twice in one.
    //
    // The DEVICE's own account, or the installed service on the box's own
    // user (`mayArm`) — not `onDeviceAccount`, which stays /home/clawbox only
    // for the jobs above: under `bun run dev` on a developer's machine the
    // janitor's scope would be that person's ~/Projects, and ten minutes
    // later it would remove their own idle worktrees and move their second
    // clones to a trash. The module refuses there as well (`start`).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const folderJanitor = require('./lib/coding-folder-janitor')
    if (folderJanitor.mayArm()) {
      folderJanitor.start()
    } else {
      console.log('[instrumentation] Not the device account or its service: the coding folder janitor is not armed')
    }
  } catch (err) {
    console.error('[instrumentation] Could not arm the coding folder janitor:', err instanceof Error ? err.message : err)
  }
  try {
    // The ClawBox AI cloud defaults (the owner's decision of 2026-09-14): a box
    // whose subscription covers the cloud voice, cloud transcription or cloud
    // embeddings is put on them, and a box whose owner pinned the engine on the
    // device is left exactly as it is. Here rather than in a boot script
    // because two of the three answers need the OpenClaw CLI and one needs an
    // HTTP probe, and a shell transcription of that rule would be a fourth
    // place it could drift.
    //
    // AFTER the boot rush, for the same reason the worktree sweep is: the
    // commonest outcome by far is "nothing to do" and nothing on the box is
    // waiting for the answer. It never rejects — see its own docblock.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { applyClawaiCloudDefaults } = require('./lib/clawai-cloud-defaults')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { reconcileChannelAudio } = require('./lib/stt-channel')
    const defaults = setTimeout(() => {
      // Then channel voice notes, on EVERY box: the applier stands down on a
      // box with no subscription, which is the box whose Whisper is all it
      // has, and it never takes the cloud row back off a box whose credential
      // stopped backing it. AFTER the applier, so the order is read from the
      // primary it may just have stored.
      void Promise.resolve(applyClawaiCloudDefaults({ trigger: 'boot' }))
        .catch(() => undefined)
        .then(() => reconcileChannelAudio({ trigger: 'boot' }))
        .catch((err: unknown) => {
          console.error('[instrumentation] Could not align channel voice notes with the transcription engines:', err instanceof Error ? err.message : err)
        })
    }, 45_000)
    defaults.unref?.()
  } catch (err) {
    console.error('[instrumentation] Could not arm the ClawBox AI cloud defaults:', err instanceof Error ? err.message : err)
  }
  try {
    // A question asked in chat outlives the process that asked it: the button
    // is still sitting in the owner's Telegram. Nothing listens for the answer
    // unless something starts listening, so a box that reboots with an
    // approval outstanding has to pick the poll back up here or the owner taps
    // into silence. Starts nothing when the feature is off or nothing is
    // waiting -- see startApprovalPoller.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const emailApproval = require('./lib/email-approval')
    emailApproval.startApprovalPoller()
  } catch (err) {
    console.error('[instrumentation] Could not resume email chat approvals:', err instanceof Error ? err.message : err)
  }
  try {
    // A mail send backend auth value an older ClawBox kept in config.json,
    // where the assistant's shell can read it, leaves it on the first read
    // (TASK-2714, src/lib/mail-draft-approval-config.ts) — read once now, so
    // an update moves it without anyone opening Settings.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { readDraftApprovalConfig } = require('./lib/mail-draft-approval-config')
    void readDraftApprovalConfig().catch((err: unknown) => {
      console.error('[instrumentation] Could not move the mail send auth value:', err instanceof Error ? err.message : err)
    })
  } catch (err) {
    console.error('[instrumentation] Could not move the mail send auth value:', err instanceof Error ? err.message : err)
  }
  try {
    // A Hermes plugin the owner installs after boot never reaches the chat on
    // its own: Hermes scans for plugins once per process, and the process
    // serving chat is a long-lived service. Nothing else on the box notices, so
    // this watches ~/.hermes and bounces the dashboard when the plugin set
    // really changes — see src/lib/hermes-plugin-reload.ts for why that restart
    // needs no privilege and must not be given one.
    //
    // Starts nothing on a box with no Hermes dashboard (`hasHermesHarness()`).
    // Its first look is a BASELINE unless the running dashboard is demonstrably
    // BEHIND the files AND those files were touched after it started — the
    // `register-mcp.sh` case, true at most once per dashboard — so an ordinary
    // web-server restart never restarts the owner's chat backend.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { startHermesPluginWatcher } = require('./lib/hermes-plugin-reload')
    startHermesPluginWatcher()
  } catch (err) {
    console.error('[instrumentation] Could not start the Hermes plugin watcher:', err instanceof Error ? err.message : err)
  }
  try {
    // OpenClaw 2026.11.3 indexes memory only with the gateway stopped; a web
    // server that exited during such a pass left the gateway stopped and a
    // hold on disk saying so (src/lib/openclaw-auth-ops.ts).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { restoreOpenclawGatewayAfterCrash } = require('./lib/openclaw-auth-ops')
    void restoreOpenclawGatewayAfterCrash().catch((err: unknown) => {
      console.error('[instrumentation] Could not start the gateway after an interrupted offline hold:', err instanceof Error ? err.message : err)
    })
  } catch (err) {
    console.error('[instrumentation] Could not check for an interrupted offline hold:', err instanceof Error ? err.message : err)
  }
  try {
    // On the OpenClaw arm the memory-status probe boots a whole OpenClaw
    // process (~8 s on a Jetson), so it is paid once, after the boot rush
    // (gateway restart, schedulers, Next's own warm-up) has passed, and the
    // first Settings → Local AI open answers from the cache.
    //
    // Armed on EVERY edition, not because the other arm is expensive — reading
    // ClawBox's own index is a couple of sqlite counts — but because the cache
    // this fills is what makes `peekMemoryStatus()` answer at all, and the
    // Local AI route peeks rather than waits. Without it the memory row on that
    // SKU is blank until something else has asked. Not under an update — see
    // armMemoryStatusWarm.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { warmMemoryStatusCache } = require('./lib/clawkeep-memory')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { updateInFlight } = require('./lib/updater')
    armMemoryStatusWarm({ warm: warmMemoryStatusCache, updateInFlight })
  } catch (err) {
    console.error('[instrumentation] Could not warm the memory status cache:', err instanceof Error ? err.message : err)
  }
  try {
    // The memory embedder is a system unit, so it outlives this process: an
    // update restarts the web server and the 2 GB embedder comes back into a
    // process with no idle timer for it. Re-arm one for a unit found running.
    // Delayed past the boot rush so the health probe is not part of it; the
    // request path arms its own timer, so a search in the meantime loses
    // nothing. See armIdleStopIfRunning.
    //
    // Deliberately NOT extended to ollama (TASK-724). It looks like the same
    // shape — a system unit with the same ten-minute standby, restarted by a
    // root shell that cannot arm a timer living in this process — but the
    // timing does not work: this fires once at boot + 15 s, while
    // step_post_update's stop and restart of ollama happen minutes later, so
    // the timer would either be armed for the WRONG ollama (and stop the one
    // the update restarts, ten minutes in) or fire before that restart and
    // leave it with no timer at all. Closing that loop needs the arm to happen
    // at the moment of the start, which only the web server can do. Recorded
    // rather than half-done.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { armIdleStopIfRunning } = require('./lib/local-ai-runtime')
    const rearm = setTimeout(() => {
      void armIdleStopIfRunning('embed').catch((err: unknown) => {
        console.warn('[instrumentation] Could not re-arm the embedder idle stop:', err instanceof Error ? err.message : err)
      })
    }, 15_000)
    rearm.unref?.()
    // An external AI engine as Local AI (TASK-2376): the on-device chat
    // runtimes stay down while it is selected — systemd starts ollama.service
    // at boot and an update's post step restarts it later, so this looks again
    // every few minutes. Nothing happens on a box with no engine.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { standDownChatRuntimesForExternalEngine, EXTERNAL_ENGINE_STAND_DOWN_MS } = require('./lib/local-ai-runtime')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { withLocalAiTransitionLock } = require('./lib/local-ai-transition-lock')
    const standDown = () => {
      // Under the engine's own transition lock: a Remove that starts Ollama
      // again must not be undone by a check that read "selected" before it.
      void withLocalAiTransitionLock(() => standDownChatRuntimesForExternalEngine()).then((stopped: { ollama: boolean; llamacpp: boolean }) => {
        if (stopped.ollama || stopped.llamacpp) {
          console.log(`[instrumentation] external AI engine selected: stopped ${[stopped.ollama && 'ollama', stopped.llamacpp && 'llama.cpp'].filter(Boolean).join(' and ')}`)
        }
      }).catch((err: unknown) => {
        console.warn('[instrumentation] external engine stand-down failed:', err instanceof Error ? err.message : err)
      })
    }
    const firstStandDown = setTimeout(standDown, 30_000)
    firstStandDown.unref?.()
    const standDownTimer = setInterval(standDown, EXTERNAL_ENGINE_STAND_DOWN_MS)
    standDownTimer.unref?.()
  } catch (err) {
    console.error('[instrumentation] Could not load the local AI runtime:', err instanceof Error ? err.message : err)
  }
  try {
    // The chat's capability facts on a Hermes box cost three Python starts on
    // a cold cache, and `use-harness-adapter` asks for them on every chat
    // mount. Pay them once here, after the boot rush, so the first chat open
    // after a restart answers from the memos. Same delay as the memory probe
    // above, on purpose: a probe that times out under boot load is held as a
    // 60 s backoff, which would hide the attach button for exactly the chat
    // open this is meant to speed up.
    //
    // Only on a Hermes box, and decided at fire time rather than now: an
    // OpenClaw box can have a `hermes` checkout and a config.yaml on disk, and
    // an ungated probe would start Python at boot for facts no OpenClaw
    // capability reads.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getActiveHarness } = require('./lib/harness')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { warmHermesFeatureMemos } = require('./lib/harness/hermes-features')
    setTimeout(() => {
      void getActiveHarness()
        .then((harness: string) => (harness === 'hermes' ? warmHermesFeatureMemos() : undefined))
        .catch(() => { /* the first chat open asks for itself */ })
    }, 45_000).unref()
  } catch (err) {
    console.error('[instrumentation] Could not warm the hermes chat capability memos:', err instanceof Error ? err.message : err)
  }
  try {
    // Monitor mode (src/lib/monitors.ts): the owner's saved monitor layout
    // put back whenever a monitor is plugged in or out, or the display session
    // restarts. Starts nothing on a box without a kiosk — every Jetson.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { startMonitorReconciler } = require('./lib/monitors')
    startMonitorReconciler()
  } catch (err) {
    console.error('[instrumentation] Could not start the monitor reconciler:', err instanceof Error ? err.message : err)
  }
  try {
    // Memory indexing is armed the same way, from its own persisted schedule.
    // Rebuilding the timer at every boot is what makes the schedule survive a
    // reboot and an update without a crontab entry to duplicate or orphan.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const memoryScheduler = require('./lib/clawkeep-memory-scheduler')
    void memoryScheduler.start().catch((err: unknown) => {
      console.error('[instrumentation] Memory index scheduler boot failed:', err instanceof Error ? err.message : err)
    })
  } catch (err) {
    console.error('[instrumentation] Could not load memory index scheduler:', err instanceof Error ? err.message : err)
  }
  try {
    // "Keep the Memory Shard index in RAM", when it was left on: the reading
    // runs in a low-priority child, never here (src/lib/memory-shard-ram.ts).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const memoryShardRam = require('./lib/memory-shard-ram')
    void memoryShardRam.startIndexInRamIfOn().catch((err: unknown) => {
      console.error('[instrumentation] Memory index RAM warm-up boot failed:', err instanceof Error ? err.message : err)
    })
  } catch (err) {
    console.error('[instrumentation] Could not load the memory index RAM warm-up:', err instanceof Error ? err.message : err)
  }
  try {
    // Prime Radiant's nightly pass, armed from its own settings file the same
    // way. Arming is a timer only: a box whose vault was never created skips
    // the slot when it fires, and nothing is created at boot.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const primeRadiantScheduler = require('./lib/prime-radiant/nightly-scheduler')
    void primeRadiantScheduler.start().catch((err: unknown) => {
      console.error('[instrumentation] Prime Radiant nightly scheduler boot failed:', err instanceof Error ? err.message : err)
    })
  } catch (err) {
    console.error('[instrumentation] Could not load the Prime Radiant nightly scheduler:', err instanceof Error ? err.message : err)
  }
  try {
    // The nightly OpenClaw database check, armed from the owner's schedule the
    // same way. A slot only starts scripts/openclaw-db-maintenance.py
    // `maintain`, which stops the gateway only when a database needs
    // compacting and the core says it is idle.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const dbMaintenanceScheduler = require('./lib/openclaw-db-maintenance-scheduler')
    void dbMaintenanceScheduler.start().catch((err: unknown) => {
      console.error('[instrumentation] OpenClaw database maintenance scheduler boot failed:', err instanceof Error ? err.message : err)
    })
  } catch (err) {
    console.error('[instrumentation] Could not load the OpenClaw database maintenance scheduler:', err instanceof Error ? err.message : err)
  }
  try {
    // The scheduled-job alerts (src/lib/job-alerts.ts): every two minutes the
    // active harness's own record of its scheduled jobs is read, and the owner
    // is told — desktop notice and Telegram — when one fails, keeps being
    // skipped or does not run when it is due. The owner's switch is in
    // Settings → Harness and is read at every check.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const jobAlertsScheduler = require('./lib/job-alerts-scheduler')
    jobAlertsScheduler.start()
  } catch (err) {
    console.error('[instrumentation] Could not arm the scheduled-job alerts:', err instanceof Error ? err.message : err)
  }
  try {
    // The per-agent spending caps' 80% notice (src/lib/agent-spend-caps-server.ts):
    // every five minutes, and only while the owner has set a cap, the capped
    // agents' spend is read and the owner told once per period. The 100% stop
    // itself is the runtimes' spend-cap plugins, at each model call.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const spendCaps = require('./lib/agent-spend-caps-server')
    spendCaps.startSpendCapSweep()
  } catch (err) {
    console.error('[instrumentation] Could not arm the spending-cap notices:', err instanceof Error ? err.message : err)
  }
  try {
    // Contacts in the chat apps who are not the owner get no commands and no
    // files of this box (src/lib/contact-tools.ts): every minute, whoever has no
    // limit on record yet gets it, and on Hermes the guard in use is the one installed.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const contactTools = require('./lib/contact-tools')
    contactTools.startContactToolsSweep()
  } catch (err) {
    console.error('[instrumentation] Could not arm the limits on contacts:', err instanceof Error ? err.message : err)
  }
  try {
    // One warning per week when a Claude account is close to a weekly limit
    // (src/lib/anthropic-weekly-warning.ts), from the readings the pool keeps.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const weeklyWarning = require('./lib/anthropic-weekly-warning')
    weeklyWarning.startWeeklyWarningSweep()
  } catch (err) {
    console.error('[instrumentation] Could not arm the weekly limit warnings:', err instanceof Error ? err.message : err)
  }
  try {
    // The weekly update check (src/lib/update-notice.ts): Monday ~10:00 on the
    // box's clock, the updater's own check, and ONE notice per new version —
    // Telegram with an Update button, or the desktop when no bot is connected.
    // A box that was off on Monday checks once at this start, a few minutes in.
    // The owner's switch is in Settings → Update and is read when the slot fires.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const updateNoticeScheduler = require('./lib/update-notice-scheduler')
    void updateNoticeScheduler.start().catch((err: unknown) => {
      console.error('[instrumentation] Weekly update check scheduler boot failed:', err instanceof Error ? err.message : err)
    })
  } catch (err) {
    console.error('[instrumentation] Could not load the weekly update check scheduler:', err instanceof Error ? err.message : err)
  }
  try {
    // The app servers that were on the desktop before the reboot (see
    // restartServerAppsAtBoot). They used to be restarted by a
    // `clawbox-app-<id>.service` the OWNER hand-wrote, uncapped and outside
    // every update; now the box starts them in the same capped scope a settle
    // uses, from the `start` command it recorded in the app's meta.json.
    //
    // Delayed past the boot rush and not awaited: each start waits up to a
    // minute for its own listener, and Next serves its first request before
    // register() resolves. An app that is late is late; the desktop icon works
    // as soon as the app answers.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { restartServerAppsAtBoot } = require('./lib/app-server-start')
    setTimeout(() => {
      void (restartServerAppsAtBoot() as Promise<string[]>)
        .then((started: string[]) => {
          if (started.length) console.log(`[instrumentation] Restarted app servers: ${started.join(', ')}`)
        })
        .catch((err: unknown) => {
          console.error('[instrumentation] Could not restart the app servers:', err instanceof Error ? err.message : err)
        })
    }, 30_000).unref()
  } catch (err) {
    console.error('[instrumentation] Could not load the app boot restart:', err instanceof Error ? err.message : err)
  }
  try {
    // The app servers the AGENT runs as user units of its own
    // (`<app>-app.service`, no cap) get the same MemoryHigh/MemoryMax a scope
    // has (see capForeignAppServers). Once after the boot pass above, then
    // every APP_CAPS_SWEEP_MS, because the agent starts such a unit whenever
    // it likes; CLAWBOX_APP_CAPS=0 turns it off.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { capForeignAppServers, APP_CAPS_SWEEP_MS } = require('./lib/app-unit-limits')
    const pass = () => {
      void (capForeignAppServers() as Promise<string[]>)
        .then((capped: string[]) => {
          if (capped.length) console.log(`[instrumentation] Capped app server units: ${capped.join(', ')}`)
        })
        .catch((err: unknown) => {
          console.error('[instrumentation] Could not cap the app server units:', err instanceof Error ? err.message : err)
        })
    }
    if (process.env.CLAWBOX_APP_CAPS !== '0') {
      setTimeout(pass, 90_000).unref()
      setInterval(pass, APP_CAPS_SWEEP_MS as number).unref()
    }
  } catch (err) {
    console.error('[instrumentation] Could not load the app unit caps:', err instanceof Error ? err.message : err)
  }
  try {
    // The codex app-servers the gateway keeps after an agent's turn, one per
    // agent and 130-260 MB each, are never closed by the pinned Codex plugin
    // (src/lib/codex-app-server-reaper.ts). Every CODEX_REAP_SWEEP_MS, one that
    // has been quiet for 30 min is stopped while the gateway reports no agent
    // work; the agent's next turn starts a fresh one. CLAWBOX_CODEX_REAP=0
    // turns it off. Starts nothing on a box with no gateway running.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { reapIdleCodexAppServers, CODEX_REAP_SWEEP_MS } = require('./lib/codex-app-server-reaper')
    const pass = () => {
      void (reapIdleCodexAppServers() as Promise<unknown[]>).catch((err: unknown) => {
        console.error('[instrumentation] Could not look for idle codex app-servers:', err instanceof Error ? err.message : err)
      })
    }
    if (process.env.CLAWBOX_CODEX_REAP !== '0') {
      setTimeout(pass, 120_000).unref()
      setInterval(pass, CODEX_REAP_SWEEP_MS as number).unref()
    }
  } catch (err) {
    console.error('[instrumentation] Could not load the codex app-server reaper:', err instanceof Error ? err.message : err)
  }
  try {
    // The coding Machines' EC2 instances (src/lib/coding-machines-ec2.ts),
    // read back from AWS by this box's tag: once shortly after boot, so an
    // instance the last server left running is stopped, ended at its lifetime
    // or ended because its machine is gone — then every EC2_SWEEP_MS. After
    // each, the team goes back for work an instance keeps (coding-team.ts
    // fetchKeptWork). On a box with no EC2 machine a pass reads the machines
    // file and the kept list and nothing else; the AWS SDK is never loaded.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { sweepEc2Machines, EC2_SWEEP_MS } = require('./lib/coding-machines-ec2')
    const pass = () => {
      void (sweepEc2Machines() as Promise<void>).catch((err: unknown) => {
        console.error('[instrumentation] Could not sweep the coding EC2 machines:', err instanceof Error ? err.message : err)
      })
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        .then(() => require('./lib/coding-team').fetchKeptWork())
        .catch((err: unknown) => {
          console.error('[instrumentation] Could not go back for kept coding work:', err instanceof Error ? err.message : err)
        })
    }
    setTimeout(pass, 60_000).unref()
    setInterval(pass, EC2_SWEEP_MS as number).unref()
  } catch (err) {
    console.error('[instrumentation] Could not load the coding EC2 sweep:', err instanceof Error ? err.message : err)
  }
  try {
    // The long work Settings started (src/lib/background-tasks.ts) is read at
    // boot, not at the first request that asks: a root step left running by
    // the last server is adopted, and installs left queued behind it move on
    // as soon as it ends — on a box nobody has opened a browser on since the
    // restart, too. Synchronous and small: one JSON file.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { resumeBackgroundTasks } = require('./lib/background-tasks')
    resumeBackgroundTasks()
  } catch (err) {
    console.error('[instrumentation] Could not resume the background tasks:', err instanceof Error ? err.message : err)
  }
}
