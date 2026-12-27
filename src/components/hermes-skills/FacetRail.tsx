'use client';

import { useId, useState } from 'react';
import { Button, Check, Icon, Pad, Section } from '@/components/kit';
import { MAX_FACET_SELECTION } from '@/lib/hermes-skills';
import { useCopy } from './copy';

// What the list can be narrowed by: grouped, multi-select, a live count beside
// every option, the ticked ones repeated as removable chips above the grid.
// It opens under the search with one button, the same place as in the App
// Store, at every width (TASK-3907: it was a column on a wide window and a
// drawer on a narrow one).
//
// Accessibility: each group is a real <fieldset>/<legend> with real checkboxes,
// so grouping, state and keyboard operation are the platform's rather than
// ours. The caller announces the result count politely on change — that lives
// with the results, not with the control that changed them.

export interface FacetOption {
  id: string;
  label: string;
  count: number;
}

export interface FacetGroupSpec {
  /** Stable id, used for the chip that removes a value from this group. */
  id: string;
  legend: string;
  options: FacetOption[];
  selected: string[];
  onToggle: (id: string) => void;
  /** A caveat about this group's counts or coverage, shown under the list. */
  note?: string;
}

/** How many options a group shows before it needs "Show all". */
const VISIBLE_OPTIONS = 6;

export function FacetRail({ groups, id, activeCount, onClearAll, footnotes }: {
  groups: FacetGroupSpec[];
  /** What the button that opens this names as the thing it opens. */
  id: string;
  activeCount: number;
  onClearAll: () => void;
  /** Caveats about the rail as a whole — scope of the counts, missing groups. */
  footnotes?: string[];
}) {
  const COPY = useCopy();
  const usable = groups.filter((g) => g.options.length > 0);
  return (
    <div id={id} data-testid="hs-filters">
      <Section title={COPY.filtersHeading} action={activeCount > 0 ? <Button kind="quiet" small onClick={onClearAll}>{COPY.filtersClearAll}</Button> : undefined}>
        <Pad>
          {usable.length === 0 ? <p className="k-small">{COPY.filtersNone}</p> : (
            <div className="hs-facets">{usable.map((group) => <FacetGroup key={group.id} group={group} />)}</div>
          )}
          {footnotes?.map((line) => <p key={line} className="k-small" style={{ marginTop: 10 }}>{line}</p>)}
        </Pad>
      </Section>
    </div>
  );
}

function FacetGroup({ group }: { group: FacetGroupSpec }) {
  const COPY = useCopy();
  const [expanded, setExpanded] = useState(false);
  const legendId = useId();
  // A ticked value is ALWAYS visible: the option lists are the top N for the
  // current query, so a selection can fall out of the visible slice — and a
  // checkbox the user cannot see is a filter the user cannot untick.
  const visible = expanded
    ? group.options
    : group.options.filter((o, i) => i < VISIBLE_OPTIONS || group.selected.includes(o.id));
  const hidden = group.options.length - visible.length;

  return (
    <fieldset aria-labelledby={legendId}>
      <legend id={legendId}>{group.legend}</legend>
      {visible.map((option) => {
        const checked = group.selected.includes(option.id);
        // At the cap, an unticked box cannot be ticked. Said with `disabled`
        // rather than by letting the click through: `toggleFacet` returns the
        // same state, so a controlled checkbox flips in the DOM and React
        // snaps it back — a control that visibly accepts a click and undoes
        // it, with no reason given. The group's note below says why.
        const atLimit = !checked && group.selected.length >= MAX_FACET_SELECTION;
        return (
          <Check
            key={option.id}
            on={checked}
            disabled={atLimit}
            testId={`hs-facet-${group.id}-${option.id}`}
            onChange={() => group.onToggle(option.id)}
            label={<><span title={option.label}>{option.label}</span><span>{option.count.toLocaleString()}</span></>}
          />
        );
      })}
      {(hidden > 0 || expanded) && (
        <Button kind="quiet" small onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>
          {expanded ? COPY.filtersShowFewer : COPY.filtersShowAll(hidden)}
        </Button>
      )}
      {group.selected.length >= MAX_FACET_SELECTION && <p className="k-small" role="status">{COPY.facetLimit(MAX_FACET_SELECTION)}</p>}
      {group.note && <p className="k-small">{group.note}</p>}
    </fieldset>
  );
}

export interface ActiveChip {
  groupId: string;
  groupLabel: string;
  id: string;
  label: string;
}

/**
 * The ticked values of every group, in rail order. Reads its labels back out of
 * the option lists, which is why a selected value is always appended to them —
 * otherwise a chip for a value that fell out of the top N would show a raw
 * registry id where the rail shows a name.
 */
export function chipsFromGroups(groups: FacetGroupSpec[]): ActiveChip[] {
  const chips: ActiveChip[] = [];
  for (const group of groups) {
    for (const id of group.selected) {
      const option = group.options.find((o) => o.id === id);
      chips.push({ groupId: group.id, groupLabel: group.legend, id, label: option?.label ?? id });
    }
  }
  return chips;
}

/** The ticked values, repeated above the grid so they are visible AND removable. */
export function ActiveFilterChips({ chips, onRemove, onClearAll }: { chips: ActiveChip[]; onRemove: (groupId: string, id: string) => void; onClearAll: () => void }) {
  const COPY = useCopy();
  if (chips.length === 0) return null;
  return (
    <div className="hs-chips" data-testid="hs-active-filters">
      {chips.map((chip) => (
        <Button
          key={`${chip.groupId}:${chip.id}`}
          small
          testId={`hs-chip-${chip.groupId}-${chip.id}`}
          onClick={() => onRemove(chip.groupId, chip.id)}
          aria-label={COPY.filterChipRemove(chip.groupLabel, chip.label)}
        >
          <span>{chip.label}</span>
          <Icon name="close" />
        </Button>
      ))}
      <Button kind="quiet" small testId="hs-clear-all" onClick={onClearAll}>{COPY.filtersClearAll}</Button>
    </div>
  );
}
