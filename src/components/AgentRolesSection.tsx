'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useT } from '@/lib/i18n';
import {
  KEPT_ROLE_FILES_DIR,
  OPEN_AGENT_ROLE_CHAT_EVENT,
  type AgentRoleListing,
  type ConnectionId,
  type OpenAgentRoleChatDetail,
} from '@/lib/agent-roles';
import { ConfirmDialog } from './hermes-skills/ConfirmDialog';
import { FOCUS_RING } from './hermes-skills/primitives';

/**
 * The store's "Agent roles" section (TASK-3711): ready assistants the owner
 * installs in one click, on both runtimes — the OpenClaw App Store and the
 * Hermes Skills store render this same component. The catalogue, the needs and
 * the install/uninstall are the routes' (src/lib/agent-roles.ts is the
 * contract); this only shows them.
 *
 * A role never promises what the box lacks: each skill and connection reads
 * present only when the route says so, and "Needs …" otherwise.
 */

const ROLES_ROUTE = '/setup-api/agent-roles';

/** Sent after an install or an uninstall, so the chat re-reads which roles it can offer. */
export const AGENT_ROLES_CHANGED_EVENT = 'clawbox:agent-roles-changed';

/** What GET /setup-api/agent-roles answers, read defensively: a row missing what the UI draws is dropped. */
function parseListing(value: unknown): AgentRoleListing[] {
  const roles = value && typeof value === 'object' ? (value as { roles?: unknown }).roles : undefined;
  if (!Array.isArray(roles)) return [];
  return roles.filter((row): row is AgentRoleListing => {
    if (!row || typeof row !== 'object') return false;
    const r = row as Partial<AgentRoleListing>;
    return typeof r.id === 'string' && typeof r.agentId === 'string' && typeof r.name === 'string'
      && typeof r.tagline === 'string' && typeof r.firstTask === 'string' && typeof r.installed === 'boolean'
      && !!r.needs && Array.isArray(r.needs.skills) && Array.isArray(r.needs.connections);
  });
}

/**
 * The roles this box lists, or null when the route did not answer with a list
 * (signed out, not the owner, an older build, offline). Never throws.
 */
export async function readAgentRoles(): Promise<AgentRoleListing[] | null> {
  return (await fetchListing()).roles ?? null;
}

type ListAnswer = { roles: AgentRoleListing[]; runtime?: string; error?: undefined } | { roles?: undefined; error: string };

/** The list, or the route's own words for why not (empty when it gave none). Never throws. */
async function fetchListing(): Promise<ListAnswer> {
  let answer: unknown = null;
  try {
    const res = await fetch(ROLES_ROUTE, { cache: 'no-store' });
    answer = await res?.json().catch(() => null);
    if (res?.ok && answer && Array.isArray((answer as { roles?: unknown }).roles)) {
      const { runtime } = answer as { runtime?: unknown };
      return { roles: parseListing(answer), ...(typeof runtime === 'string' ? { runtime } : {}) };
    }
  } catch {
    // Offline or signed out: no words from the route.
  }
  const routeError = answer && typeof answer === 'object' ? (answer as { error?: unknown }).error : undefined;
  return { error: typeof routeError === 'string' ? routeError : '' };
}

/** The detail a role's chat is opened with (src/lib/agent-roles.ts). */
export function roleChatDetail(role: Pick<AgentRoleListing, 'agentId' | 'id' | 'name' | 'firstTask'>): OpenAgentRoleChatDetail {
  return { agentId: role.agentId, roleId: role.id, name: role.name, firstTask: role.firstTask };
}

// Product names read the same in every language; "Email" alone is a word.
const CONNECTION_NAMES: Record<Exclude<ConnectionId, 'email'>, string> = {
  google: 'Google',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  discord: 'Discord',
  github: 'GitHub',
  shopify: 'Shopify',
  slack: 'Slack',
  hubspot: 'HubSpot',
  salesforce: 'Salesforce',
  linkedin: 'LinkedIn',
  x: 'X',
  instagram: 'Instagram',
  facebook: 'Facebook',
  notion: 'Notion',
  quickbooks: 'QuickBooks',
  xero: 'Xero',
  stripe: 'Stripe',
  'home-assistant': 'Home Assistant',
  zoom: 'Zoom',
};

type Busy = 'install' | 'uninstall';
/** What the owner confirms: the install the dialog was shown for, as the list named it, and the files the box refused to delete unnamed. */
interface Shown { runtime?: string; install?: number; files?: string[] }

function RoleTile({ icon, large }: { icon: string; large?: boolean }) {
  return (
    <div
      className={`${large ? 'w-16 h-16 rounded-2xl' : 'w-11 h-11 rounded-xl'} shrink-0 flex items-center justify-center bg-[var(--coral-bright)]/15 text-[var(--coral-bright)]`}
      aria-hidden="true"
    >
      <span className="material-symbols-rounded" style={{ fontSize: large ? 34 : 24 }}>{icon}</span>
    </div>
  );
}

function InstalledBadge({ label }: { label: string }) {
  return (
    <span className="shrink-0 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-500/15 text-emerald-300">
      <span className="material-symbols-rounded" style={{ fontSize: 12 }} aria-hidden="true">check</span>
      {label}
    </span>
  );
}

export default function AgentRolesSection({ query = '' }: { query?: string }) {
  const { t } = useT();
  const [roles, setRoles] = useState<AgentRoleListing[]>([]);
  /** The runtime that list is of. */
  const [runtime, setRuntime] = useState<string>();
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  /** Why the last list read failed (empty when the route gave no words); null when it did not. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, Busy>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  /** Per role, the folder its last uninstall put its files in (src/lib/agent-role-files.ts). */
  const [kept, setKept] = useState<Record<string, string | undefined>>({});
  const [confirmUninstall, setConfirmUninstall] = useState<(Shown & { id: string }) | null>(null);
  /** Per role, the files its uninstall would delete as credentials: refused until the owner confirms exactly these. */
  const [toDelete, setToDelete] = useState<Record<string, Shown & { files: string[] }>>({});
  /** A role whose Chat found no chat on this page to open (the standalone store page). */
  const [chatHint, setChatHint] = useState<string | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const returnFocusId = useRef<string | null>(null);
  const mounted = useRef(true);
  // Set again on every mount: StrictMode unmounts and remounts once in development.
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false };
  }, []);

  /** The newest list read: an older answer that arrives after it is dropped. */
  const loadSeq = useRef(0);

  /**
   * The box's answer applied. The first read shows its own state; a re-read
   * after an action keeps the list on screen, with a banner when it failed.
   */
  const apply = useCallback((seq: number, answer: ListAnswer) => {
    if (!mounted.current || seq !== loadSeq.current) return;
    if (answer.roles) {
      setRoles(answer.roles);
      setRuntime(answer.runtime);
      setLoadError(null);
      setPhase('ready');
      return;
    }
    setLoadError(answer.error);
    setPhase(prev => (prev === 'ready' ? prev : 'error'));
  }, []);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    apply(seq, await fetchListing());
  }, [apply]);

  useEffect(() => {
    const seq = ++loadSeq.current;
    void fetchListing().then(answer => apply(seq, answer));
  }, [apply]);

  const act = useCallback(async (role: AgentRoleListing, kind: Busy, shown?: Shown) => {
    setBusy(prev => ({ ...prev, [role.id]: kind }));
    setErrors(prev => {
      if (!(role.id in prev)) return prev;
      const next = { ...prev };
      delete next[role.id];
      return next;
    });
    setChatHint(null);
    let failure: string | null = null;
    let folder: string | undefined;
    let refused: (Shown & { files: string[] }) | null = null;
    try {
      const res = await fetch(`${ROLES_ROUTE}/${kind}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: role.id, deleteFiles: shown?.files, runtime: shown?.runtime, install: shown?.install }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: unknown; error?: unknown; kept?: unknown; code?: unknown; files?: unknown } | null;
      if (typeof data?.kept === 'string') folder = data.kept;
      if (data?.code === 'files_to_confirm' && Array.isArray(data.files)) {
        refused = { ...shown, files: data.files.filter(file => typeof file === 'string') };
      }
      if (!refused && (!res.ok || data?.ok !== true)) {
        failure = typeof data?.error === 'string' && data.error ? data.error : t('agentRoles.actionFailed');
      }
    } catch {
      failure = t('agentRoles.actionFailed');
    }
    // Whatever happened, the box's own answer is what is shown next.
    await load();
    // Also once the section is gone (the owner switched tabs): the chat re-reads its roles.
    window.dispatchEvent(new CustomEvent(AGENT_ROLES_CHANGED_EVENT));
    if (!mounted.current) return;
    setBusy(prev => {
      const next = { ...prev };
      delete next[role.id];
      return next;
    });
    setKept(prev => ({ ...prev, [role.id]: folder }));
    if (failure) setErrors(prev => ({ ...prev, [role.id]: failure as string }));
    if (refused) setToDelete(prev => ({ ...prev, [role.id]: refused as Shown & { files: string[] } }));
  }, [load, t]);

  const chat = useCallback((role: AgentRoleListing) => {
    // page.tsx takes the event (and opens the chat); a page with no chat on it leaves it unhandled.
    const taken = !window.dispatchEvent(new CustomEvent<OpenAgentRoleChatDetail>(OPEN_AGENT_ROLE_CHAT_EVENT, {
      detail: roleChatDetail(role),
      cancelable: true,
    }));
    setChatHint(taken ? null : role.id);
  }, []);

  const open = useCallback((role: AgentRoleListing) => {
    returnFocusId.current = role.id;
    setChatHint(null);
    setSelectedId(role.id);
  }, []);
  const back = useCallback(() => {
    setChatHint(null);
    setSelectedId(null);
  }, []);

  const selected = selectedId ? roles.find(r => r.id === selectedId) ?? null : null;

  // Focus goes into the detail when it opens, and back to the card it came
  // from when it closes: each swap unmounts the element that held it.
  useLayoutEffect(() => {
    if (selected) {
      headingRef.current?.focus();
      return;
    }
    const id = returnFocusId.current;
    if (!id) return;
    returnFocusId.current = null;
    for (const node of rootRef.current?.querySelectorAll<HTMLElement>('[data-role-open]') ?? []) {
      if (node.dataset.roleOpen === id) {
        node.focus();
        break;
      }
    }
  // Keyed on the id: a re-read after an action must not move focus again.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = q
      ? roles.filter(r => `${r.name}\n${r.tagline}\n${r.description}`.toLowerCase().includes(q))
      : roles;
    return { installed: match.filter(r => r.installed), available: match.filter(r => !r.installed) };
  }, [roles, query]);

  const connectionName = (id: ConnectionId) => (id === 'email' ? t('agentRoles.connEmail') : CONNECTION_NAMES[id] ?? id);

  // The first that was refused: a second one waits until its dialog is closed.
  const deleteRole = roles.find(r => r.id === Object.keys(toDelete)[0]) ?? null;
  const closeDelete = (id: string) => setToDelete(prev => {
    const next = { ...prev };
    delete next[id];
    return next;
  });
  // None of the files that were confirmed is left: asked again without a list.
  const emptied = deleteRole && toDelete[deleteRole.id].files.length === 0 ? { ...toDelete[deleteRole.id], id: deleteRole.id, files: undefined } : null;
  const confirmed: (Shown & { id: string }) | null = confirmUninstall ?? emptied;
  const confirmRole = roles.find(r => r.id === confirmed?.id) ?? null;
  const closeConfirm = (id: string) => {
    setConfirmUninstall(null);
    closeDelete(id);
  };
  const dialog = confirmRole ? (
    <ConfirmDialog
      title={t('agentRoles.confirmTitle', { name: confirmRole.name })}
      icon="delete"
      tone="danger"
      confirmLabel={t('agentRoles.uninstall')}
      onConfirm={() => {
        closeConfirm(confirmRole.id);
        void act(confirmRole, 'uninstall', confirmed ?? undefined);
      }}
      onCancel={() => closeConfirm(confirmRole.id)}
    >
      <p>{t('agentRoles.confirmBody', { name: confirmRole.name })}</p>
      <p className="mt-2">{t('agentRoles.confirmFiles', { folder: KEPT_ROLE_FILES_DIR })}</p>
      <p className="mt-2">{t('agentRoles.confirmChats')}</p>
    </ConfirmDialog>
  ) : deleteRole && (
    <ConfirmDialog
      // A dialog of its own: focus goes into it anew.
      key={`delete-${deleteRole.id}`}
      title={t('agentRoles.confirmTitle', { name: deleteRole.name })}
      icon="delete"
      tone="danger"
      confirmLabel={t('agentRoles.deleteConfirm')}
      onConfirm={() => {
        closeDelete(deleteRole.id);
        void act(deleteRole, 'uninstall', toDelete[deleteRole.id]);
      }}
      onCancel={() => closeDelete(deleteRole.id)}
    >
      <p>{t('agentRoles.deleteFiles')}</p>
      <ul
        tabIndex={0}
        aria-label={t('agentRoles.deleteFiles')}
        data-testid={`agent-role-delete-files-${deleteRole.id}`}
        className={`max-h-[30vh] overflow-y-auto list-none px-3 py-2 space-y-1 rounded-lg border border-[var(--border-subtle)] text-xs text-[var(--text-primary)] ${FOCUS_RING}`}
      >
        {toDelete[deleteRole.id].files.map(file => <li key={file} className="break-words">{file}</li>)}
      </ul>
      {!deleteRole.removing && <p>{t('agentRoles.deleteSave', { name: deleteRole.name })}</p>}
    </ConfirmDialog>
  );

  /** Install; on an installed role "Update": the same install again, which rewrites its persona and skills from what the box has now. */
  const installButton = (role: AgentRoleListing, large = false) => {
    const working = busy[role.id] === 'install';
    return (
      <button
        type="button"
        data-testid={`agent-role-${role.installed ? 'update' : 'install'}-${role.id}`}
        disabled={!!busy[role.id]}
        aria-busy={working || undefined}
        onClick={(e) => { e.stopPropagation(); void act(role, 'install'); }}
        className={`inline-flex items-center gap-1.5 rounded-md font-semibold ${role.installed ? 'bg-white/10 text-[var(--text-primary)]' : 'bg-[var(--coral-bright)] text-white'} hover:opacity-90 transition-opacity disabled:opacity-60 disabled:cursor-wait ${FOCUS_RING} ${
          large ? 'px-5 py-2 text-sm' : 'px-3 py-1 text-xs'
        }`}
      >
        {working && <span className="w-3 h-3 border-2 border-white/40 border-t-white rounded-full motion-safe:animate-spin" aria-hidden="true" />}
        {role.installed ? t('agentRoles.update') : working ? t('agentRoles.installing') : t('agentRoles.install')}
      </button>
    );
  };

  const chatButton = (role: AgentRoleListing, large = false) => (
    <button
      type="button"
      data-testid={`agent-role-chat-${role.id}`}
      disabled={!!busy[role.id]}
      aria-label={t('agentRoles.chatWith', { name: role.name })}
      onClick={(e) => { e.stopPropagation(); chat(role); }}
      className={`inline-flex items-center gap-1.5 rounded-md font-semibold bg-[var(--coral-bright)] text-white hover:opacity-90 transition-opacity disabled:opacity-60 ${FOCUS_RING} ${
        large ? 'px-5 py-2 text-sm' : 'px-3 py-1 text-xs'
      }`}
    >
      <span className="material-symbols-rounded" style={{ fontSize: large ? 18 : 15 }} aria-hidden="true">chat</span>
      <span className="truncate">{large ? t('agentRoles.chatWith', { name: role.name }) : t('agentRoles.chat')}</span>
    </button>
  );

  const errorLine = (role: AgentRoleListing) => errors[role.id] ? (
    <p role="alert" data-testid={`agent-role-error-${role.id}`} className="relative z-10 mt-2 text-xs text-red-300 break-words">
      {errors[role.id]}
    </p>
  ) : null;

  const keptLine = (role: AgentRoleListing) => kept[role.id] ? (
    <p role="status" data-testid={`agent-role-kept-${role.id}`} className="relative z-10 mt-2 text-xs text-[var(--text-secondary)] break-words">
      {t('agentRoles.filesKept', { name: role.name, folder: kept[role.id] as string })}
    </p>
  ) : null;

  const hintLine = (role: AgentRoleListing) => chatHint === role.id ? (
    <p role="status" className="relative z-10 mt-2 text-xs text-[var(--text-secondary)]">
      {t('agentRoles.chatElsewhere', { name: role.name })}
    </p>
  ) : null;

  const card = (role: AgentRoleListing) => (
    <li
      key={role.id}
      data-testid={`agent-role-card-${role.id}`}
      onClick={() => open(role)}
      className={`relative h-full card-surface rounded-2xl p-3 flex gap-3 border hover:border-[var(--coral-bright)]/40 transition-colors cursor-pointer ${
        role.installed ? 'border-[var(--coral-bright)]/30' : 'border-[var(--border-subtle)]'
      }`}
    >
      <RoleTile icon={role.icon} />
      <div className="flex-1 min-w-0 flex flex-col">
        <div className="flex items-start gap-2 min-w-0">
          <h4 className="font-medium text-sm min-w-0 flex-1 text-[var(--text-primary)]">
            {/* Stretched over the card: the whole card opens the detail, with
                ONE tab stop for it (Enter and Space are the button's own). */}
            <button
              type="button"
              data-role-open={role.id}
              onClick={(e) => { e.stopPropagation(); open(role); }}
              className={`text-left w-full truncate rounded after:absolute after:inset-0 after:rounded-2xl ${FOCUS_RING}`}
            >
              {role.name}
            </button>
          </h4>
          {role.installed && <InstalledBadge label={t('agentRoles.installedBadge')} />}
        </div>
        <p className="text-xs text-[var(--text-secondary)] mt-1 line-clamp-2">{role.tagline}</p>
        <div className="mt-auto pt-2 relative z-10 flex items-center gap-2 min-w-0">
          {role.installed && !role.removing ? chatButton(role) : installButton(role)}
        </div>
        {errorLine(role)}
        {keptLine(role)}
        {hintLine(role)}
      </div>
    </li>
  );

  const grid = (list: AgentRoleListing[]) => (
    <ul role="list" className="grid grid-cols-1 @sm:grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-4 gap-3 list-none p-0 m-0">
      {list.map(card)}
    </ul>
  );

  const groupHeading = (text: string) => (
    <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)] mb-2">{text}</h3>
  );

  let body: ReactNode;
  if (selected) {
    const role = selected;
    const working = busy[role.id];
    body = (
      <div data-testid={`agent-role-detail-${role.id}`}>
        <button
          type="button"
          onClick={back}
          className={`inline-flex items-center gap-1 rounded-md px-2 py-1 -ml-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] ${FOCUS_RING}`}
        >
          <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">arrow_back</span>
          {t('agentRoles.back')}
        </button>
        <div className="mt-3 flex gap-4 items-start min-w-0">
          <RoleTile icon={role.icon} large />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <h3 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-[var(--text-primary)] break-words focus:outline-none">
                {role.name}
              </h3>
              {role.installed && <InstalledBadge label={t('agentRoles.installedBadge')} />}
            </div>
            <p className="text-sm text-[var(--text-secondary)] mt-0.5">{role.tagline}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {role.installed ? (
                <>
                  {!role.removing && chatButton(role, true)}
                  {installButton(role, true)}
                  <button
                    type="button"
                    data-testid={`agent-role-uninstall-${role.id}`}
                    disabled={!!working}
                    aria-busy={working === 'uninstall' || undefined}
                    onClick={(e) => { e.stopPropagation(); setConfirmUninstall({ id: role.id, runtime, install: role.install }); }}
                    className={`px-4 py-2 rounded-md text-sm font-medium bg-red-500/10 text-red-300 hover:bg-red-500/20 transition-colors disabled:opacity-60 disabled:cursor-wait ${FOCUS_RING}`}
                  >
                    {working === 'uninstall' ? t('agentRoles.uninstalling') : t('agentRoles.uninstall')}
                  </button>
                </>
              ) : installButton(role, true)}
            </div>
            {errorLine(role)}
            {keptLine(role)}
            {hintLine(role)}
          </div>
        </div>

        <p className="mt-5 text-sm text-[var(--text-primary)]/90 whitespace-pre-line break-words">{role.description}</p>

        <div className="mt-5 grid gap-3 @2xl:grid-cols-2">
          <section className="card-surface rounded-xl border border-[var(--border-subtle)] p-3 min-w-0">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)] mb-1.5">{t('agentRoles.persona')}</h4>
            <p className="text-sm text-[var(--text-primary)]">{t('agentRoles.personaName', { name: role.persona?.name ?? role.name })}</p>
          </section>
          <section className="card-surface rounded-xl border border-[var(--border-subtle)] p-3 min-w-0">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)] mb-1.5">{t('agentRoles.firstTask')}</h4>
            <p className="text-sm text-[var(--text-primary)] whitespace-pre-line break-words" data-testid={`agent-role-first-task-${role.id}`}>{role.firstTask}</p>
            <p className="mt-1.5 text-[11px] text-[var(--text-secondary)]">{t('agentRoles.firstTaskNote')}</p>
          </section>
          <section className="card-surface rounded-xl border border-[var(--border-subtle)] p-3 min-w-0">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)] mb-1.5">{t('agentRoles.skills')}</h4>
            {role.needs.skills.length === 0 ? (
              <p className="text-sm text-[var(--text-secondary)]">{t('agentRoles.noSkills')}</p>
            ) : (
              <ul className="space-y-2 list-none p-0 m-0">
                {role.needs.skills.map(skill => (
                  <li key={skill.name} className="flex items-start gap-2 min-w-0" data-testid={`agent-role-skill-${role.id}-${skill.name}`}>
                    <span className={`material-symbols-rounded shrink-0 ${skill.present ? 'text-emerald-400' : 'text-amber-300'}`} style={{ fontSize: 18 }} aria-hidden="true">
                      {skill.present ? 'check_circle' : 'info'}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm text-[var(--text-primary)] break-words">
                        {skill.present
                          ? <><span className="font-medium">{skill.name}</span> <span className="text-xs text-emerald-300">· {t('agentRoles.ready')}</span></>
                          : <span className="font-medium text-amber-200">{t('agentRoles.needs', { name: skill.name })}</span>}
                        {skill.optional && <span className="text-xs text-[var(--text-secondary)]"> · {t('agentRoles.optional')}</span>}
                      </p>
                      <p className="text-xs text-[var(--text-secondary)] break-words">{skill.why}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="card-surface rounded-xl border border-[var(--border-subtle)] p-3 min-w-0">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)] mb-1.5">{t('agentRoles.connections')}</h4>
            {role.needs.connections.length === 0 ? (
              <p className="text-sm text-[var(--text-secondary)]">{t('agentRoles.noConnections')}</p>
            ) : (
              <ul className="space-y-2 list-none p-0 m-0">
                {role.needs.connections.map(conn => (
                  <li key={conn.id} className="flex items-start gap-2 min-w-0" data-testid={`agent-role-connection-${role.id}-${conn.id}`}>
                    <span className={`material-symbols-rounded shrink-0 ${conn.connected ? 'text-emerald-400' : 'text-amber-300'}`} style={{ fontSize: 18 }} aria-hidden="true">
                      {conn.connected ? 'check_circle' : 'info'}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm text-[var(--text-primary)] break-words">
                        {conn.connected
                          ? <><span className="font-medium">{connectionName(conn.id)}</span> <span className="text-xs text-emerald-300">· {t('agentRoles.connected')}</span></>
                          : <span className="font-medium text-amber-200">{t('agentRoles.needs', { name: connectionName(conn.id) })}</span>}
                      </p>
                      <p className="text-xs text-[var(--text-secondary)] break-words">{conn.why}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    );
  } else if (phase === 'loading') {
    body = <p role="status" className="py-8 text-center text-sm text-[var(--text-secondary)]">{t('agentRoles.loading')}</p>;
  } else if (phase === 'error') {
    body = (
      <div className="py-8 text-center" role="alert">
        <p className="text-sm text-[var(--text-primary)]">{t('agentRoles.loadError')}</p>
        {loadError && <p className="mt-1 text-xs text-[var(--text-secondary)] break-words">{loadError}</p>}
        <button
          type="button"
          onClick={() => { setPhase('loading'); void load(); }}
          className={`mt-3 px-4 py-1.5 rounded-md text-xs font-semibold bg-[var(--coral-bright)] text-white hover:opacity-90 ${FOCUS_RING}`}
        >
          {t('agentRoles.retry')}
        </button>
      </div>
    );
  } else if (roles.length === 0) {
    body = <p className="py-8 text-center text-sm text-[var(--text-secondary)]">{t('agentRoles.empty')}</p>;
  } else if (shown.installed.length === 0 && shown.available.length === 0) {
    body = <p className="py-8 text-center text-sm text-[var(--text-secondary)]">{t('agentRoles.noMatch')}</p>;
  } else {
    body = (
      <div className="space-y-5">
        {shown.installed.length > 0 && (
          <div data-testid="agent-roles-installed">
            {groupHeading(t('agentRoles.installedHeading'))}
            {grid(shown.installed)}
          </div>
        )}
        {shown.available.length > 0 && (
          <div data-testid="agent-roles-available">
            {groupHeading(t('agentRoles.availableHeading'))}
            {grid(shown.available)}
          </div>
        )}
      </div>
    );
  }

  return (
    <section
      ref={rootRef}
      data-testid="agent-roles-section"
      aria-labelledby="agent-roles-title"
      className="@container text-[var(--text-primary)]"
    >
      {dialog}
      {!selected && (
        <div className="mb-4">
          <h2 id="agent-roles-title" className="text-sm font-semibold text-[var(--text-primary)]">{t('agentRoles.title')}</h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)] max-w-2xl">{t('agentRoles.intro')}</p>
        </div>
      )}
      {selected && <h2 id="agent-roles-title" className="sr-only">{t('agentRoles.title')}</h2>}
      {/* A re-read after an action failed: the list on screen is the last one read. */}
      {phase === 'ready' && loadError !== null && (
        <div
          role="alert"
          data-testid="agent-roles-refresh-error"
          className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300"
        >
          <span className="min-w-0 flex-1 break-words">{t('agentRoles.loadError')}{loadError ? ` ${loadError}` : ''}</span>
          <button
            type="button"
            onClick={() => { void load(); }}
            className={`shrink-0 rounded-md px-2 py-0.5 font-semibold text-[var(--text-primary)] hover:bg-white/10 ${FOCUS_RING}`}
          >
            {t('agentRoles.retry')}
          </button>
        </div>
      )}
      {body}
    </section>
  );
}
