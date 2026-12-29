import type { Result } from '../../contracts/search.js';
import type { ResultSort } from '../../contracts/preferences.js';
import { distinctIndexerCount, type ResultGroup } from './group.js';

/** Trackers carrying each row's release: in the flat view a row still counts its whole group. */
export function trackerCoverage(groups: readonly ResultGroup[]): ReadonlyMap<Result, number> {
  const coverage = new Map<Result, number>();
  for (const group of groups) {
    const count = distinctIndexerCount(group.rows);
    for (const row of group.rows) coverage.set(row, count);
  }
  return coverage;
}

type SortFields = { low: number; score: number; trackers: number; seeders: number };

/** Compared in order, highest first. `low` is 0 for releases with a negative tier score. */
const SORT_ORDER: Record<ResultSort, (keyof SortFields)[]> = {
  best: ['low', 'trackers', 'score', 'seeders'],
  score: ['score', 'trackers', 'seeders'],
  trackers: ['trackers', 'score', 'seeders'],
  seeders: ['seeders', 'trackers', 'score'],
};

/** Sorts cards, each a group or a single row. Ties keep their order. */
export function sortCards<T extends { rows: readonly Result[] }>(
  cards: readonly T[],
  sort: ResultSort,
  coverage: ReadonlyMap<Result, number>,
  scoreOf: (row: Result) => number,
): T[] {
  const order = SORT_ORDER[sort];
  return cards
    .map((card) => {
      const primary = card.rows[0]!;
      const score = scoreOf(primary);
      const fields: SortFields = {
        low: score < 0 ? 0 : 1,
        score,
        trackers: coverage.get(primary) ?? 1,
        seeders: Math.max(...card.rows.map((row) => row.seeders ?? 0)),
      };
      return { card, fields };
    })
    .sort((left, right) => {
      for (const field of order) {
        const difference = right.fields[field] - left.fields[field];
        if (difference) return difference;
      }
      return 0;
    })
    .map(({ card }) => card);
}
