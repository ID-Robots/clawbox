'use client';

import { Icon, Status, Tag } from '@/components/kit';
import { sourceUrlParts } from '@/lib/hermes-skills';
import { useQuietLook } from '@/lib/quiet-look';
import { useCopy } from './copy';
import '../store/store.css';

// The small marks of the Hermes Skills store, on the kit (TASK-3907).

/** How far it can be believed. Only two things are worth a colour: checked by somebody, or by nobody. */
export function TrustChip({ trust, provider }: { trust?: string; provider?: string }) {
  const COPY = useCopy();
  const key = COPY.trustKey(trust);
  const label = COPY.trustBucket(key);
  return (
    <span title={COPY.trustHelp(key)}>
      <Tag tone={key === 'official' || key === 'trusted' ? 'good' : undefined}>{provider ? `${label} · ${provider}` : label}</Tag>
    </span>
  );
}

/** What the check found while it was installed. */
export function ScanChip({ verdict, findings }: { verdict?: string; findings?: number }) {
  const COPY = useCopy();
  if (!verdict) return null;
  const clean = verdict.toLowerCase() === 'safe' && !findings;
  return <Status tone={clean ? 'good' : 'warn'}>{clean ? COPY.scanPassed : COPY.scanFlagged(findings || 0)}</Status>;
}

// Category/tag → material symbol. Skills have no icons of their own, so the
// tile is derived from what the skill IS; the letter is the last resort.
const TILE_ICONS: [RegExp, string][] = [
  [/secur|password|secret|auth|vault/i, 'shield'],
  [/dev|code|git|program|software|engineer/i, 'code'],
  // Whole words: "trAIns" and "HTML" are neither.
  [/data|analytic|sql|\bml\b|\bai\b|model/i, 'database'],
  [/finance|payment|invoice|account|billing/i, 'payments'],
  [/write|note|doc|content|blog|markdown/i, 'edit_note'],
  [/research|search|browse|web|scrap/i, 'travel_explore'],
  [/media|image|video|audio|music|design|creative/i, 'palette'],
  [/mail|email|message|chat|social|communi/i, 'forum'],
  [/home|device|iot|smart/i, 'home_iot_device'],
  [/product|task|calendar|todo|schedul/i, 'checklist'],
  [/agent|automation|workflow|bot/i, 'smart_toy'],
];

function tileIcon(seed: string): string | null {
  for (const [re, icon] of TILE_ICONS) {
    if (re.test(seed)) return icon;
  }
  return null;
}

/** The new look's tiles, in the desktop icons' own colours: a free hue would come out brown or olive for some. */
const TILE_COLOURS = ['#475569', '#1d4ed8', '#0f766e', '#15803d', '#c2410c', '#be123c', '#4338ca'];

export function SkillTile({ name, category, tags, large }: { name: string; category?: string; tags?: string[]; large?: boolean }) {
  const quiet = useQuietLook();
  const icon = tileIcon([category, ...(tags || []), name].filter(Boolean).join(' '));
  // Deterministic hue from the category/name so a skill always looks the same.
  const hueSeed = category || name || '?';
  let h = 0;
  for (let i = 0; i < hueSeed.length; i++) h = (h * 31 + hueSeed.charCodeAt(i)) % 360;
  const ground = quiet ? TILE_COLOURS[h % TILE_COLOURS.length] : `hsl(${h} 45% 32%)`;
  return (
    <span className="st-icon" data-big={large ? '' : undefined} style={{ backgroundColor: ground }} aria-hidden="true">
      {icon ? <Icon name={icon} /> : (name[0] || '?').toUpperCase()}
    </span>
  );
}

/**
 * A provenance URL rendered so the part that identifies THIS skill survives the
 * clip. The label is the scheme-stripped URL split at `sourceUrlParts`: the
 * shared-prefix `head` takes the ellipsis, the identifying `tail` is pinned and
 * never clipped, so two skills that share a long source prefix (every browse.sh
 * skill does) no longer read as the same link. The full URL rides along in the
 * href and the title, so hover and click still get the exact address.
 */
export function ExternalUrl({ href }: { href: string }) {
  const { head, tail } = sourceUrlParts(href);
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" title={href} className="k-link hs-url">
      {head && <span>{head}</span>}
      <span>{tail}</span>
    </a>
  );
}
