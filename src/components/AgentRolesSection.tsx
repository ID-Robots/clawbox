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
import { Button, Icon, Loading, Note, Pad, PageHeader, SearchBox, Section, State, Status } from './kit';
import './store/store.css';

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
  return <span className="st-icon st-role" data-big={large ? '' : undefined} aria-hidden="true"><Icon name={icon} /></span>;
}

export default function AgentRolesSection() {
  const { t } = useT();
  const [query, setQuery] = useState('');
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
      <p>{t('agentRoles.confirmFiles', { folder: KEPT_ROLE_FILES_DIR })}</p>
      <p>{t('agentRoles.confirmChats')}</p>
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
        className="k-log"
      >
        {toDelete[deleteRole.id].files.map(file => <li key={file}>{file}</li>)}
      </ul>
      {!deleteRole.removing && <p>{t('agentRoles.deleteSave', { name: deleteRole.name })}</p>}
    </ConfirmDialog>
  );

  /** Install; on an installed role "Update": the same install again, which rewrites its persona and skills from what the box has now. */
  const installButton = (role: AgentRoleListing, large = false) => {
    const working = busy[role.id] === 'install';
    return (
      <Button small={!large} kind={large && !role.installed ? 'main' : 'key'} icon={role.installed ? 'refresh' : 'download'} disabled={!!busy[role.id]} busy={working} onClick={(e) => { e.stopPropagation(); void act(role, 'install'); }} testId={`agent-role-${role.installed ? 'update' : 'install'}-${role.id}`}>
        {role.installed ? t('agentRoles.update') : working ? t('agentRoles.installing') : t('agentRoles.install')}
      </Button>
    );
  };

  const chatButton = (role: AgentRoleListing, large = false) => (
    <Button small={!large} kind={large ? 'main' : 'key'} icon="chat" disabled={!!busy[role.id]} aria-label={t('agentRoles.chatWith', { name: role.name })} onClick={(e) => { e.stopPropagation(); chat(role); }} testId={`agent-role-chat-${role.id}`}>
      {large ? t('agentRoles.chatWith', { name: role.name }) : t('agentRoles.chat')}
    </Button>
  );

  /** What the last press on a role came to: why not, where its files went, or where its chat is. */
  const says = (role: AgentRoleListing) => (
    <>
      {errors[role.id] && <span className="st-says" data-tone="bad" role="alert" data-testid={`agent-role-error-${role.id}`}>{errors[role.id]}</span>}
      {kept[role.id] && <span className="st-says" role="status" data-testid={`agent-role-kept-${role.id}`}>{t('agentRoles.filesKept', { name: role.name, folder: kept[role.id] as string })}</span>}
      {chatHint === role.id && <span className="st-says" role="status">{t('agentRoles.chatElsewhere', { name: role.name })}</span>}
    </>
  );

  // The name is the button and covers the card: the whole card opens the role, with ONE tab stop for it.
  const card = (role: AgentRoleListing) => (
    <li key={role.id} className="st-card" data-testid={`agent-role-card-${role.id}`} data-bad={errors[role.id] ? '' : undefined} onClick={() => open(role)}>
      <RoleTile icon={role.icon} />
      <div>
        <h4 className="st-name"><button type="button" data-role-open={role.id} onClick={(e) => { e.stopPropagation(); open(role); }}>{role.name}</button></h4>
        <p className="st-about">{role.tagline}</p>
        <div className="st-do">
          {role.installed && <Status tone="good">{t('agentRoles.installedBadge')}</Status>}
          {role.installed && !role.removing ? chatButton(role) : installButton(role)}
          {says(role)}
        </div>
      </div>
    </li>
  );
  const group = (title: string, list: AgentRoleListing[], testId: string) => list.length > 0 && (
    <Section title={title} bare testId={testId}><ul className="st-grid">{list.map(card)}</ul></Section>
  );

  /** One thing a role works with: here, or still needed, and what for. */
  const need = (testId: string, name: string, has: boolean, ready: string, why: string, optional?: boolean) => (
    <li key={testId} data-testid={testId} data-tone={has ? 'good' : 'warn'}>
      <Icon name={has ? 'check_circle' : 'info'} />
      <span className="k-row-text">
        <span className="k-row-label">{has ? <>{name} <span className="k-small">· {ready}</span></> : t('agentRoles.needs', { name })}{optional && <span className="k-small"> · {t('agentRoles.optional')}</span>}</span>
        <span className="k-row-help">{why}</span>
      </span>
    </li>
  );
  const detail = (role: AgentRoleListing) => (
    <div className="k-stack" data-testid={`agent-role-detail-${role.id}`}>
      <button type="button" className="k-back k-back-in" onClick={back}><Icon name="chevron_left" />{t('agentRoles.back')}</button>
      <div className="st-head">
        <RoleTile icon={role.icon} large />
        <div>
          <h3 ref={headingRef} tabIndex={-1} className="k-title">{role.name}</h3>
          <p className="k-about">{role.tagline}</p>
          <div className="st-do">
            {role.installed && <Status tone="good">{t('agentRoles.installedBadge')}</Status>}
            {role.installed && !role.removing && chatButton(role, true)}
            {installButton(role, true)}
            {role.installed && (
              <Button kind="quiet" tone="bad" icon="delete" disabled={!!busy[role.id]} busy={busy[role.id] === 'uninstall'} onClick={(e) => { e.stopPropagation(); setConfirmUninstall({ id: role.id, runtime, install: role.install }); }} testId={`agent-role-uninstall-${role.id}`}>
                {busy[role.id] === 'uninstall' ? t('agentRoles.uninstalling') : t('agentRoles.uninstall')}
              </Button>
            )}
            {says(role)}
          </div>
        </div>
      </div>
      <Section>
        <Pad><p className="k-plain" style={{ whiteSpace: 'pre-line' }}>{role.description}</p></Pad>
        <Pad><p className="k-row-label">{t('agentRoles.persona')}</p><p className="k-small">{t('agentRoles.personaName', { name: role.persona?.name ?? role.name })}</p></Pad>
      </Section>
      <Section title={t('agentRoles.firstTask')} about={t('agentRoles.firstTaskNote')}>
        <Pad><p className="k-plain" style={{ whiteSpace: 'pre-line' }} data-testid={`agent-role-first-task-${role.id}`}>{role.firstTask}</p></Pad>
      </Section>
      <Section title={t('agentRoles.skills')}>
        <Pad>{role.needs.skills.length === 0 ? <p className="k-small">{t('agentRoles.noSkills')}</p> : <ul className="st-needs">{role.needs.skills.map((one) => need(`agent-role-skill-${role.id}-${one.name}`, one.name, one.present, t('agentRoles.ready'), one.why, one.optional))}</ul>}</Pad>
      </Section>
      <Section title={t('agentRoles.connections')}>
        <Pad>{role.needs.connections.length === 0 ? <p className="k-small">{t('agentRoles.noConnections')}</p> : <ul className="st-needs">{role.needs.connections.map((one) => need(`agent-role-connection-${role.id}-${one.id}`, connectionName(one.id), one.connected, t('agentRoles.connected'), one.why))}</ul>}</Pad>
      </Section>
    </div>
  );

  let body: ReactNode;
  if (selected) body = detail(selected);
  else if (phase === 'loading') body = <Loading label={t('agentRoles.loading')} rows={5} />;
  else if (phase === 'error') {
    body = <State icon="cloud_off" alert title={t('agentRoles.loadError')} action={<Button kind="main" icon="refresh" onClick={() => { setPhase('loading'); void load(); }}>{t('agentRoles.retry')}</Button>}>{loadError || undefined}</State>;
  } else if (roles.length === 0) body = <State icon="groups" title={t('agentRoles.empty')} />;
  else if (shown.installed.length === 0 && shown.available.length === 0) body = <State icon="search_off" title={t('agentRoles.noMatch')} action={<Button icon="close" onClick={() => setQuery('')}>{t('st.clear')}</Button>} />;
  else {
    body = (
      <>
        {group(t('agentRoles.installedHeading'), shown.installed, 'agent-roles-installed')}
        {group(t('agentRoles.availableHeading'), shown.available, 'agent-roles-available')}
      </>
    );
  }

  return (
    <section ref={rootRef} className="k-stack" data-testid="agent-roles-section" aria-labelledby="agent-roles-title">
      {dialog}
      {selected ? <h2 id="agent-roles-title" className="k-sr">{t('agentRoles.title')}</h2> : <PageHeader id="agent-roles-title" title={t('agentRoles.title')} about={t('agentRoles.intro')} />}
      {!selected && roles.length > 0 && <div className="k-tools st-tools" role="search"><SearchBox value={query} onChange={setQuery} label={t('store.searchApps')} clear={t('st.clear')} /></div>}
      {/* A re-read after an action failed: the list on screen is the last one read. */}
      {phase === 'ready' && loadError !== null && (
        <Note tone="bad" title={t('agentRoles.loadError')} testId="agent-roles-refresh-error" action={<Button small icon="refresh" onClick={() => { void load(); }}>{t('agentRoles.retry')}</Button>}>{loadError || undefined}</Note>
      )}
      {body}
    </section>
  );
}
