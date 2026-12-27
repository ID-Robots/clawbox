'use client'

import React, { useCallback, useEffect, useId, useLayoutEffect, useState } from 'react'
import { useT } from '@/lib/i18n'
import { ButtonLink, Buttons, Icon, Note } from './kit'
import { VIBRANT_CLAWD_SLUG } from '@/lib/pet-builtin'
import { announcePetChanged } from '@/lib/pet-client'

// ── Settings → Appearance → Mascot pet ──
//
// On every edition since 2026-09-07 (the owner's ask: "add the mascots when we
// are on openclaw"). It still gates itself on the route: a server that
// predates pets, or one that cannot be reached, answers no `supported: true`
// and this whole card renders nothing.
//
// On Hermes a pick writes through `hermes pets install` + `hermes pets
// select`, which means config.yaml — the same store the Hermes CLI, TUI and
// desktop app read, so `hermes pets select boba` in the in-UI terminal moves
// this picker too. On OpenClaw the same route downloads the curated sheet
// into ClawBox's own store and keeps the pick in the config store.
//
// THE FIRST TILE is what the desktop wears with no pet picked. Where ClawBox's
// own harness runs (`placeholder: "crab"`) that body is the ClawBox crab, and
// since 2026-09-17 the crab is itself a pet — the bundled `vibrant-clawd` pack
// — so the tile is drawn from that pack's own sheet, through the same
// thumbnail route every other tile uses, under the crab's own localised name.
// It is the ONLY tile that pack gets there: a second "Vibrant Clawd" beside it
// (owner, 2026-09-18) offered one body twice. On a Hermes-only box the first
// tile is still "None" — the egg — and the bundled pack stays an ordinary
// gallery tile, because the crab is ClawBox's brand and not a stand-in on
// someone else's harness.
//
// The tiles show `by <author>`: Petdex art stays credited to whoever submitted
// it, and the footer says plainly where the sprites come from and that they
// download to this device rather than shipping with ClawBox. The one exception
// is ClawBox's own `vibrant-clawd`, which is bundled and wears a "Built in"
// badge instead.

interface GalleryPet {
  slug: string
  displayName: string
  kind: string
  submittedBy: string
  curated: boolean
  /** Ships with ClawBox: no download, works offline, cannot be removed.
   *  Absent from a server that predates the bundled pack. */
  builtin?: boolean
  installed: boolean
}

interface Gallery {
  supported: boolean
  /** What the desktop wears with no pet picked; absent from an older server. */
  placeholder?: 'crab' | 'egg'
  /**
   * Which harnesses this box runs. It decides what the crab tile POSTS, not
   * what it draws: `dual` is the one edition where the crab is the placeholder
   * AND the pick lands in a store other surfaces read. Absent from an older
   * server, which is read as "not dual" — the behaviour that box already had.
   */
  edition?: 'openclaw' | 'hermes' | 'dual'
  enabled: boolean
  activeSlug: string
  defaultSlug?: string
  galleryUrl?: string
  pets: GalleryPet[]
}

interface PetTileProps {
  /** Which sheet the preview is cut from — not necessarily what a click picks. */
  slug: string
  label: string
  /** Already interpolated ("by railly"), or empty for a pet with no author. */
  byline: string
  /** "Built in" / "Curated", or nothing. Hidden while the tile is selected. */
  badge: string | null
  selected: boolean
  busy: boolean
  busyLabel: string
  disabled: boolean
  onClick: () => void
  testId?: string
}

/** One gallery tile. Shared by the brand crab and by every pet, so the crab
 *  cannot drift into a second look for the same grid. */
function PetTile({
  slug, label, byline, badge, selected, busy, busyLabel, disabled, onClick, testId,
}: PetTileProps) {
  return (
    <button type="button" className="set-pet" data-testid={testId} onClick={onClick} disabled={disabled} aria-pressed={selected} title={byline ? `${label} — ${byline}` : label}>
      <span className="set-pet-frame">
        {/* A frame cut out by the box, not the 2.2 MB sheet and not a link out. A 404 (offline, or a pet
            taken down since) leaves the name, which stands under it for that reason. */}
        <img
          src={`/setup-api/pets/thumb?slug=${encodeURIComponent(slug)}`}
          alt=""
          loading="lazy"
          onError={e => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden' }}
        />
        {busy && <span role="status" className="set-pet-busy"><Icon name="" spin />{busyLabel}</span>}
        {selected && <Icon name="check" />}
      </span>
      <span className="set-pet-name">{label}</span>
      {byline && <span className="k-row-help">{byline}</span>}
      {/* "Built in" outranks "Curated": what the owner needs to know is that it is on the box already and needs no internet. */}
      {badge && <span className="k-row-help">{badge}</span>}
    </button>
  )
}

/** How many tiles stand in the grid's first row; null where the page has not been laid out. */
function useFirstRow(grid: HTMLElement | null): number | null {
  const [count, setCount] = useState<number | null>(null)
  useLayoutEffect(() => {
    if (!grid) return
    const measure = () => {
      const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean)
      // A grid that is not drawn answers its rule, not its columns.
      setCount(columns.length > 0 && columns.every(column => /^[\d.]+px$/.test(column)) ? columns.length : null)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(measure)
    watch.observe(grid)
    return () => watch.disconnect()
  }, [grid])
  return count
}

export default function PetPicker() {
  const { t } = useT()
  const [grid, setGrid] = useState<HTMLElement | null>(null)
  const row = useFirstRow(grid)
  const [all, setAll] = useState(false)
  const gridId = useId()
  const [gallery, setGallery] = useState<Gallery | null>(null)
  const [busySlug, setBusySlug] = useState<string | null>(null)
  const [error, setError] = useState(false)

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch('/setup-api/pets?gallery=1', { cache: 'no-store', signal })
      if (!res.ok) return
      const data = (await res.json()) as Gallery
      if (data && data.supported) setGallery(data)
      else setGallery({ supported: false, enabled: false, activeSlug: '', pets: [] })
    } catch {
      // Never surface a load failure as a broken panel: an unreachable route
      // just means no pet card, exactly as on OpenClaw.
    }
  }, [])

  useEffect(() => {
    const ac = new AbortController()
    load(ac.signal)
    return () => ac.abort()
  }, [load])

  const choose = useCallback(async (slug: string | null) => {
    setBusySlug(slug ?? '__off__')
    setError(false)
    try {
      const res = await fetch('/setup-api/pets/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug }),
      })
      if (!res.ok) { setError(true); return }
      announcePetChanged()
      await load()
    } catch {
      setError(true)
    } finally {
      setBusySlug(null)
    }
  }, [load])

  if (!gallery || !gallery.supported) return null

  const activeSlug = gallery.enabled ? gallery.activeSlug : ''
  const byline = (author: string) =>
    author ? t('settings.mascot.petBy').replace('{author}', author) : ''

  // Where the "no pet" body is the crab, the crab IS the bundled pet: it leads
  // the grid once, wearing the crab's name, and is filtered out of the gallery
  // list so the same body cannot be offered twice.
  const brandSlug = gallery.placeholder === 'crab' ? VIBRANT_CLAWD_SLUG : null
  const brandRow = brandSlug ? gallery.pets.find(p => p.slug === brandSlug) : undefined
  const pets = brandSlug ? gallery.pets.filter(p => p.slug !== brandSlug) : gallery.pets
  // Worn whether the box landed on the brand body by itself (nothing picked, or
  // the pet switched off) or the slug is the owner's explicit pick — the route
  // resolves both to the same descriptor, so both must light the same tile.
  const brandSelected = activeSlug === '' || activeSlug === brandSlug
  // WHAT the crab tile posts, which is not the same answer on both crab
  // editions. On `dual` the picker's writes go through the `hermes pets` CLI
  // into config.yaml — the store the Hermes TUI and the upstream desktop app
  // read — where "no pet" is `pets off` and those surfaces then wear nothing
  // while ClawBox's own desktop falls back to the crab. So there the tile
  // SELECTS the pack, which is the only thing that puts the crab on all three,
  // and the copy into the harness store that costs (`materialiseBuiltinPet`)
  // is the reason it can show a busy state. On an openclaw-only box nothing
  // else reads that store, `{ slug: null }` already IS the crab, and selecting
  // the slug would reach the same body through a Petdex install that has never
  // heard of it — a route that can fail, for no visible difference.
  // With no pack on the device there is nothing to select on either edition.
  const brandChoice = brandSlug && brandRow?.installed && gallery.edition === 'dual' ? brandSlug : null

  const more = gallery.galleryUrl || 'https://petdex.dev'
  const noneSelected = brandSlug ? brandSelected : activeSlug === ''
  // The first tile and as many pets as fit beside it; the rest behind the triangle.
  const folds = row !== null && pets.length + 1 > row
  const shown = folds && !all ? pets.slice(0, row - 1) : pets
  // One chosen further down is named beside the triangle while it is folded away.
  const chosenBelow = pets.find(p => p.slug === activeSlug && !shown.includes(p))
  return (
    <div className="k-pad">
      <div>
        <h4 className="k-row-label">{t('settings.mascot.pets')}</h4>
        <p className="k-small">{t('settings.mascot.petHint')}</p>
      </div>
      <div className="set-pets" id={gridId} ref={setGrid}>
        {/* The first tile draws what the box wears with nothing picked, and posts `brandChoice` (see above):
            `{ slug: null }` on Hermes — the desktop stays bare with the egg — and on an openclaw-only box, where
            "no pet" already IS the crab; the bundled slug on a `dual` box, whose Hermes-owned surfaces read the
            same store and would otherwise be left with no pet at all. */}
        {brandRow?.installed ? (
          <PetTile
            testId="pet-tile-none"
            slug={brandRow.slug}
            label={t('settings.mascot.petCrab')}
            byline={byline(brandRow.submittedBy)}
            badge={t('settings.mascot.petBuiltin')}
            selected={brandSelected}
            /* Only the dual pick copies anything (the pack into the harness store); where the tile posts
               "no pet" nothing is fetched, so there is no "Downloading…" to show. */
            busy={brandChoice !== null && busySlug === brandChoice}
            busyLabel={t('settings.mascot.petInstalling')}
            disabled={busySlug !== null}
            onClick={() => choose(brandChoice)}
          />
        ) : (
          <button type="button" className="set-pet" data-testid="pet-tile-none" onClick={() => choose(null)} disabled={busySlug !== null} aria-pressed={noneSelected}>
            <span className="set-pet-frame">{brandSlug ? <img src="/clawbox-crab.png" alt="" /> : <Icon name="block" />}{noneSelected && brandSlug && <Icon name="check" />}</span>
            <span className="set-pet-name">{t(brandSlug ? 'settings.mascot.petCrab' : 'settings.mascot.petNone')}</span>
          </button>
        )}
        {shown.map(p => (
          <PetTile
            key={p.slug}
            slug={p.slug}
            label={p.displayName}
            byline={byline(p.submittedBy)}
            badge={p.builtin ? t('settings.mascot.petBuiltin') : p.curated ? t('settings.mascot.petCurated') : null}
            selected={activeSlug === p.slug}
            busy={busySlug === p.slug}
            busyLabel={t('settings.mascot.petInstalling')}
            disabled={busySlug !== null}
            onClick={() => choose(p.slug)}
          />
        ))}
      </div>
      {folds && (
        <button type="button" className="set-pets-more" data-testid="pet-more" aria-expanded={all} aria-controls={gridId} aria-label={t(all ? 'settings.mascot.petFewer' : 'settings.mascot.petAll')} title={t(all ? 'settings.mascot.petFewer' : 'settings.mascot.petAll')} onClick={() => setAll(!all)}>
          <Icon name="arrow_drop_down" />
        </button>
      )}
      {chosenBelow && <p className="k-small set-pets-chosen" data-testid="pet-chosen-below"><Icon name="check" /> {chosenBelow.displayName}</p>}
      {error && <Note tone="bad">{t('settings.mascot.petInstallFailed')}</Note>}
      {/* It OPENS Petdex and does not install from it: `pet-curated.ts` is the standing decision. Most of that gallery
          is fan art of other people's characters with no blanket licence, so ClawBox offers the `/curated/` ones and
          links out for the rest. The browser makes the request, not the box. */}
      <Buttons><ButtonLink small icon="open_in_new" href={more} testId="pet-more-on-petdex">{t('settings.mascot.petMoreOnPetdex')}</ButtonLink></Buttons>
      <p className="k-small">{t('settings.mascot.petAttribution')} <a className="k-link" href={more} target="_blank" rel="noreferrer noopener">{t('settings.mascot.petBrowseAll')}</a></p>
    </div>
  )
}
