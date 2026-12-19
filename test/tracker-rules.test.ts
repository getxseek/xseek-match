import { expect, it } from 'vitest';
import { rulesForSite } from '../src/domain/tracker-rules/lookup';
import { trackerRulesSnapshot } from '../src/domain/tracker-rules/rules.generated';
import {
  formatSeedTime,
  minSeedHours,
  rankStanding,
} from '../src/domain/tracker-rules/tracker-rules';

const GIB = 1024 ** 3;

it('works out seed time from the release', () => {
  const split = { minSeedDaysEpisode: 1, minSeedDaysSeason: 5 };
  expect(minSeedHours(split, 'Show.S01E02.1080p.WEB-DL-GRP', GIB)).toBe(24);
  expect(minSeedHours(split, 'Show.2026.12.19.1080p.WEB-DL-GRP', GIB)).toBe(24);
  expect(minSeedHours(split, 'Show.S01.1080p.WEB-DL-GRP', GIB)).toBe(120);

  const sized = {
    minSeedHours: 72,
    minSeedHoursPerGib: 5,
    minSeedHoursOverGib: 10,
    maxSeedDays: 21,
  };
  expect(minSeedHours(sized, 'Film.2024', 5 * GIB)).toBe(72);
  expect(minSeedHours(sized, 'Film.2024', 20 * GIB)).toBe(122);
  expect(minSeedHours(sized, 'Film.2024', 500 * GIB)).toBe(504);

  expect(minSeedHours({ minRatio: 1 }, 'Film.2024', GIB)).toBeNull();
  expect(minSeedHours(undefined, 'Film.2024', GIB)).toBeNull();
});

it('formats seed time without understating it', () => {
  expect(formatSeedTime(24)).toBe('1 day');
  expect(formatSeedTime(80)).toBe('80 hours');
  expect(formatSeedTime(120)).toBe('5 days');
  expect(formatSeedTime(170.2)).toBe('8 days');
});

it('finds the held rank and the next one on its track', () => {
  const ranks = [
    { name: 'User' },
    { name: 'Power User', minRatio: 0.8 },
    { name: 'Seeder', track: 'Seeder', minRatio: 0.5 },
    { name: 'Elite', minRatio: 1 },
  ];
  const names = (group?: string) => {
    const { current, next } = rankStanding({ ranks }, group);
    return [current?.name, next?.name];
  };
  expect(names('power user')).toEqual(['Power User', 'Elite']);
  expect(names('Seeder')).toEqual(['Seeder', undefined]);
  expect(names('Elite')).toEqual(['Elite', undefined]);
  expect(names('Staff')).toEqual([undefined, undefined]);
  expect(names(undefined)).toEqual([undefined, undefined]);
  expect(rankStanding(undefined, 'User')).toEqual({});
});

it('finds bundled rules by hostname', () => {
  const { hosts, rules } = trackerRulesSnapshot.trackers[0]!;
  expect(rulesForSite(`https://www.${hosts[0]}/`)).toBe(rules);
  expect(rulesForSite('https://unknown.example')).toBeUndefined();
  expect(rulesForSite(null)).toBeUndefined();
  const all = trackerRulesSnapshot.trackers.flatMap((tracker) => tracker.hosts);
  expect(new Set(all).size).toBe(all.length);
});
