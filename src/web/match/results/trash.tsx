import { Award } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { Result, ResultGroup } from '../../../domain/matching/group';
import {
  classifyContent,
  rankRelease,
  type ContentHint,
  type TrashRank,
  type TrashSnapshot,
} from '../../../domain/trash/trash-tiers';
import type { ParsedRelease } from '../../../parser/types';
import { preferences } from '../settings/common/preferences';

export const TRASH_PREFERENCE = 'xseek-match-trash';

export function useTrashEnabled(): boolean {
  const read = () => preferences.getItem(TRASH_PREFERENCE) === 'true';
  const [enabled, setEnabled] = useState(read);
  useEffect(() => {
    const sync = () => setEnabled(read());
    window.addEventListener('preferences-changed', sync);
    return () => window.removeEventListener('preferences-changed', sync);
  }, []);
  return enabled;
}

/** The format data is loaded only once tiers are turned on. */
export function useTrashSnapshot(enabled: boolean): TrashSnapshot | null {
  const [snapshot, setSnapshot] = useState<TrashSnapshot | null>(null);
  useEffect(() => {
    if (!enabled || snapshot) return;
    let live = true;
    void import('../../../domain/trash/formats.generated').then((module) => {
      if (live) setSnapshot(module.trashSnapshot);
    });
    return () => {
      live = false;
    };
  }, [enabled, snapshot]);
  return enabled ? snapshot : null;
}

/** Ranks keyed by each card's first row, for grouped and flat views alike. */
export type TrashRanks = ReadonlyMap<Result, TrashRank | null>;

export function useTrashRanks(
  snapshot: TrashSnapshot | null,
  groups: readonly ResultGroup[],
  visibleResults: readonly Result[],
  parsedByRow: ReadonlyMap<Result, ParsedRelease>,
  hint: ContentHint,
  grouped: boolean,
): TrashRanks | null {
  const { kind, anime } = hint;
  return useMemo(() => {
    if (!snapshot) return null;
    const ranks = new Map<Result, TrashRank | null>();
    const rank = (rows: readonly Result[], parsed: ParsedRelease | undefined) => {
      const primary = rows[0]!;
      if (ranks.has(primary) || !parsed) return;
      const content = classifyContent(parsed, rows, { kind, anime });
      ranks.set(primary, rankRelease(snapshot, primary.title, parsed, content));
    };
    if (grouped) for (const group of groups) rank(group.rows, group.representative);
    else for (const row of visibleResults) rank([row], parsedByRow.get(row));
    return ranks;
  }, [snapshot, groups, visibleResults, parsedByRow, kind, anime, grouped]);
}

const CONTENT_LABEL = {
  movie: 'Radarr',
  series: 'Sonarr',
} as const;

export function TrashBadge({ rank }: { rank: TrashRank }) {
  return (
    <span className={`trash-tier${rank.score < 0 ? ' low' : ''}`} title={describeTrashRank(rank)}>
      <Award size={14} strokeWidth={1.6} />
      <span>{rank.label}</span>
    </span>
  );
}

/** `TRaSH Sonarr anime: Anime Web Tier 05 (+200)`, for a tooltip. */
export function describeTrashRank(rank: TrashRank): string {
  const profile = `${CONTENT_LABEL[rank.content.kind]}${rank.content.anime ? ' anime' : ''}`;
  return `TRaSH ${profile}: ${rank.formats.join(', ')} (${rank.score > 0 ? '+' : ''}${rank.score})`;
}
