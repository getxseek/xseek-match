import { Award } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { Result, ResultGroup } from '../../../domain/matching/group';
import {
  animeShows,
  classifyShowContent,
  rankShowRelease,
  type ContentHint,
  type TrashRank,
  type TrashSnapshot,
} from '../../../domain/trash/trash-tiers';
import {
  DEFAULT_DICTIONARRY_PROFILE,
  dictionarryTiers,
  type DictionarrySnapshot,
} from '../../../domain/trash/dictionarry';
import type { ParsedRelease } from '../../../parser/types';
import { preferences } from '../settings/common/preferences';

export const TIERS_PREFERENCE = 'xseek-match-tiers';

export type TierSource = 'trash' | 'dictionarry';
export type TierSettings = { enabled: boolean; source: TierSource; profile: string };

export function readTierSettings(): TierSettings {
  const fallback: TierSettings = {
    enabled: false,
    source: 'trash',
    profile: DEFAULT_DICTIONARRY_PROFILE,
  };
  try {
    return { ...fallback, ...JSON.parse(preferences.getItem(TIERS_PREFERENCE) ?? '{}') };
  } catch {
    return fallback;
  }
}

export function useTierSettings(): TierSettings {
  const [settings, setSettings] = useState(readTierSettings);
  useEffect(() => {
    const sync = () => setSettings(readTierSettings());
    window.addEventListener('preferences-changed', sync);
    return () => window.removeEventListener('preferences-changed', sync);
  }, []);
  return settings;
}

/** The format data is loaded only once tiers are turned on, and only for the chosen source. */
export function useTierSnapshot({ enabled, source, profile }: TierSettings): TrashSnapshot | null {
  const [trash, setTrash] = useState<TrashSnapshot | null>(null);
  const [dictionarry, setDictionarry] = useState<DictionarrySnapshot | null>(null);
  const wanted = enabled ? source : null;
  useEffect(() => {
    let live = true;
    if (wanted === 'trash' && !trash)
      void import('../../../domain/trash/formats.generated').then((module) => {
        if (live) setTrash(module.trashSnapshot);
      });
    if (wanted === 'dictionarry' && !dictionarry)
      void import('../../../domain/trash/dictionarry.generated').then((module) => {
        if (live) setDictionarry(module.dictionarrySnapshot);
      });
    return () => {
      live = false;
    };
  }, [wanted, trash, dictionarry]);
  return useMemo(() => {
    if (wanted === 'trash') return trash;
    if (wanted === 'dictionarry' && dictionarry) return dictionarryTiers(dictionarry, profile);
    return null;
  }, [wanted, trash, dictionarry, profile]);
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
    // From every result, so filtering rows out does not change a show's scores.
    const shows = animeShows(parsedByRow, { kind, anime });
    const rank = (rows: readonly Result[], parsed: ParsedRelease | undefined) => {
      const primary = rows[0]!;
      if (ranks.has(primary) || !parsed) return;
      const content = classifyShowContent(parsed, rows, { kind, anime }, shows);
      ranks.set(primary, rankShowRelease(snapshot, primary.title, parsed, content));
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
  const app = CONTENT_LABEL[rank.content.kind];
  const profile = rank.source === 'TRaSH' && rank.content.anime ? `${app} anime` : app;
  return `${rank.source} ${profile}: ${rank.formats.join(', ')} (${rank.score > 0 ? '+' : ''}${rank.score})`;
}
