import { describe, expect, it } from 'vitest';
import { resultSorts, validPreference, type ResultSort } from '../src/contracts/preferences';
import type { Result } from '../src/contracts/search';
import { groupResults } from '../src/domain/matching/group';
import { sortCards, trackerCoverage } from '../src/domain/matching/result-sort';

const SCORES: Record<string, number> = { TOP: 1700, WIDE: 1600, LOW: -10000 };

function rows(group: string, trackers: number, seeders?: number): Result[] {
  return Array.from({ length: trackers }, (_, index) => ({
    title: `Some.Show.S01.1080p.WEB-DL.H.264-${group}`,
    guid: `${group}-${index}`,
    indexerId: index + 1,
    indexer: `Tracker ${index + 1}`,
    size: 1000,
    seeders,
  }));
}

const groupOf = (row: Result) => row.title.split('-').at(-1)!;
const scoreOf = (row: Result) => SCORES[groupOf(row)] ?? 0;
const results = [
  ...rows('LOW', 5, 1),
  ...rows('NONE', 1),
  ...rows('TOP', 1, 9),
  ...rows('WIDE', 4, 3),
];
const groups = groupResults(results);
const coverage = trackerCoverage(groups);

describe('result sorting', () => {
  it.each<[ResultSort, string[]]>([
    ['best', ['WIDE', 'TOP', 'NONE', 'LOW']],
    ['score', ['TOP', 'WIDE', 'NONE', 'LOW']],
    ['trackers', ['LOW', 'WIDE', 'TOP', 'NONE']],
    ['seeders', ['TOP', 'WIDE', 'LOW', 'NONE']],
  ])('%s', (sort, expected) => {
    const sorted = sortCards(groups, sort, coverage, scoreOf);
    expect(sorted.map((group) => groupOf(group.rows[0]!))).toEqual(expected);
  });

  it('breaks a tie on trackers by score', () => {
    const tied = groupResults([...rows('WIDE', 4), ...rows('TOP', 4)]);
    const sorted = sortCards(tied, 'best', trackerCoverage(tied), scoreOf);
    expect(sorted.map((group) => groupOf(group.rows[0]!))).toEqual(['TOP', 'WIDE']);
  });

  it('counts the whole group for single rows', () => {
    const cards = results.map((row) => ({ rows: [row] }));
    const sorted = sortCards(cards, 'best', coverage, scoreOf);
    expect(sorted.slice(0, 5).map((card) => groupOf(card.rows[0]!))).toEqual([
      'WIDE',
      'WIDE',
      'WIDE',
      'WIDE',
      'TOP',
    ]);
  });

  it('accepts only known sorts as a preference', () => {
    for (const sort of resultSorts)
      expect(validPreference('xseek-match-sort', JSON.stringify(sort))).toBe(true);
    expect(validPreference('xseek-match-sort', '"newest"')).toBe(false);
  });
});
