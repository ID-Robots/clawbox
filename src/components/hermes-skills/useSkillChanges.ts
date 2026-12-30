'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SkillDangerWarning } from '@/lib/hermes-skill-capabilities';
import { type HermesSkill, type InstalledHermesSkill, isRemovableOrigin } from '@/lib/hermes-skills';
import { announceSkillChange } from '@/lib/skill-change-message';
import { saidBy } from '@/lib/failure-words';
import { type SkillsCopy, useCopy } from './copy';
import type { useInstalledSkills } from './useInstalledSkills';
import type { DetailController } from './useSkillDetail';

/**
 * Putting a skill on the box and taking it off (TASK-3907: moved out of
 * HermesSkillsStore.tsx as it was). What the routes answer, what the card says
 * to it, and the questions that have to be answered first.
 */

export type AnySkill = HermesSkill | InstalledHermesSkill;
/**
 * `unknown` is not a failure. `too_large` means the CLI's own output overran
 * the read cap AFTER it ran, so whether the skill landed is not established —
 * red chrome and "could not install" would be the false failure the copy for
 * that code exists to remove.
 */
export type ProgressState = { status: 'working' | 'success' | 'error' | 'unknown'; /** What is being done is taking it off the box. */ removing?: boolean; message?: string };

/**
 * A refusal whose CODE says the outcome was not established, not that it failed.
 *
 * `too_large` — the CLI ran and its output overran the read cap.
 * `uninstall_unproven` — the CLI hit its deadline AND the hub lock could not be
 *   read, so the one piece of evidence a removal has is missing. (A deadline
 *   that left the skill plainly still listed is NOT here: that is a failure,
 *   and it answers `cli_timeout`.)
 */
const UNKNOWN_OUTCOME_CODES = new Set(['too_large', 'uninstall_unproven']);

class RefusalError extends Error {
  readonly outcome: 'failed' | 'unknown';
  constructor(message: string, code: unknown) {
    super(message);
    this.name = 'RefusalError';
    this.outcome = typeof code === 'string' && UNKNOWN_OUTCOME_CODES.has(code) ? 'unknown' : 'failed';
  }
}

function outcomeOf(err: unknown): 'failed' | 'unknown' {
  return err instanceof RefusalError ? err.outcome : 'failed';
}

/**
 * What a Remove button needs: the lock.json key the CLI takes, the key this
 * component tracks progress under, and the detail-cache key(s) the answer is
 * stored beneath. The last one is why `identifier` is carried separately — the
 * detail cache is keyed by registry identifier, so invalidating only the lock
 * name left a removed skill still reading as installed on its Browse card.
 */
export type UninstallTarget = {
  /** The lock key — `hermes skills uninstall`'s positional argument. */
  name: string;
  key: string;
  identifier?: string;
  /**
   * What the owner READ on the card. A ClawHub row's display name ("QR Code
   * Decode") is not its lock key ("qr-code-decode"), and the install path
   * announces the display name — so without this the same skill appeared in
   * the owner's own transcript under two different names.
   */
  label?: string;
};

/** The fields of an install/uninstall refusal the card reads. */
type RefusalBody = {
  code?: string;
  name?: string;
  warning?: { verdict?: string; trust?: string };
  /** `ambiguous_name`: the lock ids the argument could not be told apart from. */
  candidates?: string[];
};

/**
 * The card's line for a refusal the route named by code, or null for a code
 * this build does not know. Every code below answers with a FIXED sentence on
 * the server — English, composed there, and painted verbatim on the card until
 * this map existed. The codes whose sentence is composed from device state
 * (`rollback_incomplete`, `removal_incomplete`, a pre-existing
 * `incomplete_install`) are deliberately not here: their branches above keep
 * the route's words until the store can describe that state itself.
 */
function installRefusalCopy(COPY: SkillsCopy, data: RefusalBody, name: string): string | null {
  switch (data.code) {
    case 'install_timeout':
      return COPY.installTimeout(name);
    case 'ambiguous_id':
      return COPY.ambiguousId;
    case 'rate_limited':
      return COPY.rateLimited;
    case 'download_failed':
      return COPY.downloadFailed;
    case 'unresolved':
      return COPY.unresolved;
    case 'install_failed':
      return COPY.installFailed;
    case 'dangerous_skill_blocked':
      return COPY.blockedByDevice(name, data.warning?.verdict, data.warning?.trust);
    case 'already_installed':
      // Two route branches share the code: the plain refusal, and the one that
      // found the installed copy's own scan verdict flagged — that one carries
      // the `warning` and the lock name.
      return data.warning
        ? COPY.alreadyInstalledFlagged(data.name || name, data.warning.verdict)
        : COPY.alreadyInstalled;
    // The CLI itself could not be run to completion. A deadline is the one
    // case with its own line; the rest are one failure to the owner.
    case 'cli_timeout':
      return COPY.installTimeout(name);
    // ...except `too_large`, which is not a failure: the installer's output
    // overran the read cap AFTER it ran, so whether the skill landed is not
    // known. The MCP tool has always told the agent exactly that ("call
    // skill_list and look for it before deciding anything"); the store said
    // "Install failed", so one device state had two contradictory stories.
    case 'too_large':
      return COPY.installUnknownOutcome(name);
    case 'cli_missing':
    case 'cli_failed':
    case 'cancelled':
      return COPY.installFailed;
    // The request itself was refused. On THIS route the offending field is
    // never something the owner typed — the store POSTs `skill.id` straight
    // off a browse card — so there is nothing for them to correct and the
    // generic line is the honest one. (The browse tab is the opposite case:
    // its 400s name the rail's own values and get their own copy.) Listed
    // rather than left to `default`, because `refusalLine` hands an unknown
    // code the route's English sentence, which is what this map exists to
    // stop.
    case 'invalid_argument':
    case 'too_many_facets':
      return COPY.installFailed;
    default:
      return null;
  }
}

function uninstallRefusalCopy(COPY: SkillsCopy, data: RefusalBody, name: string): string | null {
  switch (data.code) {
    case 'builtin_skill':
      return COPY.builtinSkill(name);
    case 'not_installed':
      return COPY.notInstalled(name);
    case 'uninstall_refused':
      return COPY.uninstallRefused;
    case 'ambiguous_name': {
      // The candidates ARE the answer here — without them the line says a
      // choice is needed and gives nothing to choose between, so an empty list
      // falls through to the route's own sentence rather than a useless one.
      const candidates = Array.isArray(data.candidates)
        ? data.candidates.filter((c): c is string => typeof c === 'string')
        : [];
      return candidates.length ? COPY.ambiguousName(name, candidates) : null;
    }
    case 'too_large':
    case 'uninstall_unproven':
      return COPY.uninstallUnknownOutcome(name);
    case 'uninstall_failed':
    case 'cli_timeout':
    case 'cli_missing':
    case 'cli_failed':
    case 'cancelled':
    // Same reasoning as the install map: the id came from the row the owner
    // clicked, not from anything they typed.
    case 'invalid_argument':
    case 'too_many_facets':
      return COPY.uninstallFailed;
    default:
      return null;
  }
}

/**
 * The line the card gets for a refusal: the copy for its code; else, for a
 * code this build does not know, the route's own sentence — a newer device may
 * name a refusal this build has no copy for, and its words beat "HTTP 502";
 * else, for no code at all (an older build, a transport error), the generic
 * line — the sentence is English composed on the server, and it goes to the
 * console, as the browse tab already does with its own.
 */
function refusalLine(copy: string | null, data: RefusalBody & { error?: unknown }, status: number, generic: string, tag: string): string {
  if (copy) return copy;
  const sentence = typeof data.error === 'string' && data.error ? data.error : `HTTP ${status}`;
  if (data.code) return sentence;
  console.error(tag, sentence);
  return generic;
}

/** A refusal is two sentences long: six seconds were not enough to read one. */
const SAID_FOR_MS = 20_000;

export function useSkillChanges(installed: ReturnType<typeof useInstalledSkills>, detail: DetailController) {
  const COPY = useCopy();
  const [progress, setProgress] = useState<Record<string, ProgressState>>({});
  const [confirmInstall, setConfirmInstall] = useState<HermesSkill | null>(null);
  const [confirmUninstall, setConfirmUninstall] = useState<UninstallTarget | null>(null);
  // TASK-452: the install route answers 409 for a skill its scanner flagged.
  // The dialog it opens is the ONLY way a `confirmDangerous: true` call is ever
  // made — the flag is never sent on a first attempt.
  const [danger, setDanger] = useState<{ skill: HermesSkill; warning: SkillDangerWarning } | null>(null);
  const [live, setLive] = useState('');

  // One timer per skill key; cleared on replacement AND on unmount so a fast
  // install→uninstall→install sequence can't leave a stale "error" behind.
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const t of map.values()) clearTimeout(t);
      map.clear();
    };
  }, []);


  // Match a browse row against the installed set on the REGISTRY IDENTIFIER
  // only. clawhub identifiers are bare names (`notion`, `arxiv`, `pdf`) and 40
  // of them are byte-identical to a bundled skill's directory, so matching on
  // the lock/directory name marked skills the user never installed as
  // "Installed" — and offered a Remove that would delete the bundled one.
  // A hub-installed skill's lock key IS a real install target, so it still
  // counts; a builtin/local one never does.
  const installedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const s of installed.skills) {
      if (s.identifier) ids.add(s.identifier);
      if (s.origin === 'hub') ids.add(s.id);
    }
    return ids;
  }, [installed.skills]);
  const installedNames = useMemo(
    () => new Set(installed.skills.map((s) => s.id)),
    [installed.skills],
  );

  const isInstalled = useCallback((skill: { id: string }) => installedIds.has(skill.id), [installedIds]);

  /** How a browse result would be removed, when the store installed it. */
  const uninstallTargetFor = useCallback(
    (skill: { id: string }): UninstallTarget | null => {
      const match = installed.skills.find(
        (s) => s.identifier === skill.id || (s.origin === 'hub' && s.id === skill.id),
      );
      // Only hub-installed skills are removable: `hermes skills uninstall`
      // works off the lock, so a Remove for anything else can only fail. The
      // rule is shared with the agent's skill_list/skill_uninstall so the page
      // and the assistant cannot answer one device state two ways.
      if (!match || !isRemovableOrigin(match.origin)) return null;
      return { name: match.id, key: skill.id, identifier: match.identifier || skill.id, label: match.name || match.id };
    },
    [installed.skills],
  );

  /** Work starts: whatever the last try left on its timer must not wipe "working" off the card half way through. */
  const begin = useCallback((key: string, removing = false) => {
    const old = timers.current.get(key);
    if (old) clearTimeout(old);
    timers.current.delete(key);
    setProgress((p) => ({ ...p, [key]: { status: 'working', removing } }));
  }, []);

  const setProgressAutoClear = useCallback((key: string, state: ProgressState, ms: number) => {
    setProgress((p) => ({ ...p, [key]: state }));
    const existing = timers.current.get(key);
    if (existing) clearTimeout(existing);
    timers.current.set(
      key,
      setTimeout(() => {
        timers.current.delete(key);
        setProgress((p) => {
          const next = { ...p };
          delete next[key];
          return next;
        });
      }, ms),
    );
  }, []);

  const doInstall = useCallback(
    async (skill: HermesSkill, confirmDangerous = false) => {
      setConfirmInstall(null);
      setDanger(null);
      const key = skill.id;
      begin(key);
      setLive(COPY.liveInstalling(skill.name));
      try {
        const res = await fetch('/setup-api/hermes/skills/install', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // The confirmation flag is only ever present on the call the danger
          // dialog makes; a plain install never carries it.
          body: JSON.stringify(confirmDangerous ? { id: skill.id, confirmDangerous: true } : { id: skill.id }),
        });
        const data = await res.json().catch(() => ({}));
        // 409 is not a failure to report — it is a question to ask. Clear the
        // in-progress state so the card is not left spinning behind the dialog.
        if (res.status === 409 && data?.code === 'dangerous_skill' && data.warning) {
          setProgress((p) => {
            const next = { ...p };
            delete next[key];
            return next;
          });
          setDanger({ skill, warning: data.warning as SkillDangerWarning });
          setLive(COPY.dangerTitle(skill.name));
          return;
        }
        if (res.status === 409 && data?.code === 'bundled_conflict') {
          throw new Error(COPY.nameConflict(String(data.conflictsWith || skill.name)));
        }
        if (res.status === 502 && data?.code === 'incomplete_install') {
          // Two device states share this code. `preexisting` means the skill was
          // already installed before this request, so the rollback deliberately
          // left the customer's copy alone — and the translated copy for the
          // other state ("Nothing was installed. Check your internet connection
          // and try again.") is false twice over: it IS installed, and the retry
          // it invites re-enters this branch, because the installer meets the
          // surviving lock entry and exits 0 without fetching anything. The
          // route's own sentence is the one that matches the device, the same
          // way `rollback_incomplete` below takes it.
          if (data.preexisting) {
            // The row they are being told to remove is the one on screen: the
            // Installed tab still holds the pre-request list.
            await installed.refresh();
            throw new Error(String(data.error || COPY.installFailed));
          }
          throw new Error(COPY.installIncomplete((data.missingFiles as string[]) || []));
        }
        // A rollback the device could not finish leaves a lock entry THIS
        // request created, and the message tells the customer to remove it from
        // this very store. The Installed tab still holds the pre-request list,
        // so the row they are being sent to is not on screen until the list is
        // re-read — the generic throw below goes straight to the error toast.
        if (res.status === 409 && data?.code === 'rollback_incomplete') {
          await installed.refresh();
          throw new Error(String(data.error || COPY.installFailed));
        }
        // Every other refusal the route names by code is said in the owner's
        // language; the route's sentence is kept only for a code this build
        // has no copy for — still better than "HTTP 502".
        if (!res.ok) {
          const body = data ?? {};
          throw new RefusalError(
            refusalLine(installRefusalCopy(COPY, body, skill.name), body, res.status, COPY.installFailed, '[skills install]'),
            body.code,
          );
        }
        setProgressAutoClear(key, { status: 'success' }, 2000);
        // The detail answer changes completely once a skill is on disk (full
        // SKILL.md, scan report, size). Dropping the cache is not enough — the
        // open detail view keys its fetch on the id, which did not change, so
        // it has to be told to run again.
        detail.refresh(key);
        setLive(COPY.liveInstalled(skill.name));
        announceSkillChange({ action: 'install', name: skill.name, id: key, kind: 'skill' });
        await installed.refresh();
      } catch (err) {
        const outcome = outcomeOf(err);
        setProgressAutoClear(
          key,
          { status: outcome === 'unknown' ? 'unknown' : 'error', message: saidBy(err, COPY.installFailed) },
          SAID_FOR_MS,
        );
        setLive(outcome === 'unknown' ? COPY.liveInstallUnknown(skill.name) : COPY.liveInstallFailed(skill.name));
        // The copy for an unknown outcome sends the owner to the Installed tab.
        // Sending them to a list this request never re-read would show them the
        // pre-request state — and a skill that DID land would be missing from
        // the one place the message told them to look.
        if (outcome === 'unknown') await installed.refresh();
      }
    },
    [COPY, begin, detail, installed, setProgressAutoClear],
  );

  const doUninstall = useCallback(
    async ({ name, key, identifier, label }: UninstallTarget) => {
      setConfirmUninstall(null);
      begin(key, true);
      setLive(COPY.liveRemoving(name));
      try {
        const res = await fetch('/setup-api/hermes/skills/uninstall', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: name }),
        });
        const data = await res.json().catch(() => ({}));
        // The mirror image on the way out: the lock entry went and the files did
        // not, so the skill comes back into the list as a local one the store
        // cannot offer to remove. The customer has to be able to see that.
        if (res.status === 409 && data?.code === 'removal_incomplete') {
          await installed.refresh();
          throw new Error(String(data.error || COPY.uninstallFailed));
        }
        if (!res.ok) {
          const body = data ?? {};
          throw new RefusalError(
            refusalLine(uninstallRefusalCopy(COPY, body, name), body, res.status, COPY.uninstallFailed, '[skills uninstall]'),
            body.code,
          );
        }
        const timer = timers.current.get(key);
        if (timer) clearTimeout(timer);
        timers.current.delete(key);
        setProgress((p) => {
          const next = { ...p };
          delete next[key];
          return next;
        });
        // Three possible cache keys for one skill: the lock name (Installed
        // tab), the registry identifier (Browse card and the detail view), and
        // whatever the button tracked progress under.
        detail.refresh(key, name, identifier);
        setLive(COPY.liveRemoved(name));
        // The display name in the sentence, the lock key beside it: the lock
        // key is the string `skill_list` and `skill_uninstall` resolve, so it
        // is what the agent can actually verify against.
        announceSkillChange({ action: 'uninstall', name: label ?? name, id: name, kind: 'skill' });
        await installed.refresh();
      } catch (err) {
        const outcome = outcomeOf(err);
        setProgressAutoClear(
          key,
          { status: outcome === 'unknown' ? 'unknown' : 'error', message: saidBy(err, COPY.uninstallFailed) },
          SAID_FOR_MS,
        );
        setLive(outcome === 'unknown' ? COPY.liveRemoveUnknown(name) : COPY.liveRemoveFailed(name));
        // Same rule as the install path: the row the message tells them to
        // check has to be the one the device holds now, not the one from before.
        if (outcome === 'unknown') await installed.refresh();
      }
    },
    [COPY, begin, detail, installed, setProgressAutoClear],
  );

  return { progress, live, confirmInstall, setConfirmInstall, confirmUninstall, setConfirmUninstall, danger, setDanger, doInstall, doUninstall, isInstalled, installedNames, uninstallTargetFor };
}

export type SkillChanges = ReturnType<typeof useSkillChanges>;
