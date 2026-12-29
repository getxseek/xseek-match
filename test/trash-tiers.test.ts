import { describe, expect, it } from 'vitest';
import { validPreference } from '../src/contracts/preferences';
import type { Result } from '../src/contracts/search';
import { dictionarryTiers } from '../src/domain/trash/dictionarry';
import { dictionarrySnapshot } from '../src/domain/trash/dictionarry.generated';
import { trashSnapshot } from '../src/domain/trash/formats.generated';
import {
  animeShows,
  classifyContent,
  classifyShowContent,
  formatMatches,
  rankRelease,
  rankShowRelease,
  shortLabel,
  type ContentHint,
  type TrashFormat,
} from '../src/domain/trash/trash-tiers';
import { parseReleaseName } from '../src/parser/parse-release-name';

function row(title: string, categories: number[] = []): Result {
  return {
    title,
    guid: title,
    indexerId: 1,
    indexer: 'Tracker',
    size: 1,
    categories: categories.map((id) => ({ id, name: '' })),
  };
}

function rank(title: string, categories: number[] = [], hint: ContentHint = {}) {
  const parsed = parseReleaseName(title);
  const content = classifyContent(parsed, [row(title, categories)], hint);
  return rankRelease(trashSnapshot, title, parsed, content);
}

describe('TRaSH tiers', () => {
  it.each([
    ['Some.Movie.2023.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX', 'WEB T1', 1700],
    ['Some.Show.S01E02.1080p.WEB-DL.DDP5.1.H.264-NTb', 'WEB T1', 1700],
    ['Some.Show.S01.1080p.BluRay.x264-DON', 'BD T1', 1800],
    ['Some.Movie.2020.2160p.UHD.BluRay.REMUX.HDR.HEVC.Atmos-FraMeSToR', 'Remux T1', 1950],
    ['Some.Movie.2020.1080p.BluRay.x264-YIFY', 'LQ', -10000],
    ['[SubsPlease] Some Show - 05 (1080p) [ABCD1234].mkv', 'WEB T5', 200],
    ['[Moxie] Some Show S01 (BD 1080p HEVC FLAC) [Dual Audio]', 'BD T1', 1400],
    ['[Ohys-Raws] Some Show - 05 (BS11 1280x720 x264 AAC)', 'Raws', -10000],
  ])('%s → %s', (title, label, score) => {
    expect(rank(title)).toMatchObject({ label, score });
  });

  it('uses the anime profile when the search or category says anime', () => {
    const title = 'Some.Show.S01.1080p.BluRay.x265-DemiHuman';
    expect(rank(title)).toBeNull();
    expect(rank(title, [5070])?.label).toBe('BD T1');
    expect(rank(title, [], { anime: true })?.content).toEqual({ kind: 'series', anime: true });
  });

  describe('a show only some trackers mark as anime', () => {
    const kitsune = 'Some.Show.S01.1080p.DSNP.WEB-DL.AAC2.0.H.264-Kitsune';
    const bloom = 'Some.Show.S01E01.1080p.DSNP.WEB-DL.AAC2.0.H.264-BLOOM';
    const subs = '[SubsPlease] Some Show - 05 (1080p) [ABCD1234].mkv';
    const raws = '[Ohys-Raws] Some Show - 05 (BS11 1280x720 x264 AAC)';
    const other = 'Some.Show.2023.1080p.WEB-DL.H.264-BLOOM';
    const rows = [row(kitsune, [5070]), row(bloom, [5000]), row(subs), row(raws), row(other)];
    const parsedByRow = new Map(rows.map((item) => [item, parseReleaseName(item.title)]));
    const shows = animeShows(parsedByRow);
    const content = (item: Result) =>
      classifyShowContent(parsedByRow.get(item)!, [item], {}, shows);
    const score = (item: Result) =>
      rankShowRelease(trashSnapshot, item.title, parsedByRow.get(item)!, content(item))?.score;

    it('takes the better of the anime and standard scores', () => {
      expect(rows.slice(0, 4).map(score)).toEqual([1700, 1600, 200, -10000]);
    });

    it('marks the whole show as anime, but not a film of the same name', () => {
      expect(content(rows[1]!).anime).toBe(true);
      expect(content(rows[4]!).anime).toBe(false);
    });
  });

  it('reads movie or series from the name before the search hint', () => {
    const movie = parseReleaseName('Some.Movie.2023.1080p.WEB-DL.H.264-FLUX');
    expect(classifyContent(movie, [], { kind: 'series' }).kind).toBe('movie');
    const bare = parseReleaseName('Some Title 1080p WEB-DL');
    expect(classifyContent(bare, [], { kind: 'movie' }).kind).toBe('movie');
    expect(classifyContent(bare, [row('x', [5040])]).kind).toBe('series');
  });

  it('follows Arr spec semantics: required, negate and one match per kind', () => {
    const format: TrashFormat = {
      name: 'Test',
      score: 1,
      specs: [
        { kind: 'source', value: 9, required: true },
        { kind: 'resolution', value: 2160, negate: true, required: true },
        { kind: 'group', value: '^(A)$' },
        { kind: 'group', value: '^(B)$' },
      ],
    };
    const release = {
      title: 't',
      group: 'B',
      source: 9,
      resolution: 1080,
      modifier: 0,
      releaseType: 0,
    };
    expect(formatMatches(format, release)).toBe(true);
    expect(formatMatches(format, { ...release, resolution: 2160 })).toBe(false);
    expect(formatMatches(format, { ...release, source: 7 })).toBe(false);
    expect(formatMatches(format, { ...release, group: 'C' })).toBe(false);
  });

  it('shortens format names', () => {
    expect(shortLabel('HD Bluray Tier 02')).toBe('BD T2');
    expect(shortLabel('UHD Bluray Tier 03')).toBe('UHD T3');
    expect(shortLabel('Anime Web Tier 01')).toBe('WEB T1');
    expect(shortLabel('LQ (Release Title)')).toBe('LQ');
    expect(shortLabel('Anime LQ Groups')).toBe('LQ');
    expect(shortLabel('WEB Scene')).toBe('WEB Scene');
    expect(shortLabel('1080p Quality Tier 2')).toBe('1080p T2');
    expect(shortLabel('WEB-DL MoVie Tier 1')).toBe('WEB T1');
    expect(shortLabel('1080p Efficient Movie Bluray Tier 3')).toBe('BD T3');
    expect(shortLabel('Remux Tier 1')).toBe('Remux T1');
    expect(shortLabel('Banned Groups (Release Title)')).toBe('Banned');
  });

  it('stores the tier source and profile', () => {
    const value = (tiers: object) => JSON.stringify(tiers);
    expect(
      validPreference(
        'xseek-match-tiers',
        value({ enabled: true, source: 'dictionarry', profile: '1080p Quality' }),
      ),
    ).toBe(true);
    expect(
      validPreference('xseek-match-tiers', value({ enabled: true, source: 'other', profile: '' })),
    ).toBe(false);
    expect(validPreference('xseek-match-tiers', 'true')).toBe(false);
  });
});

describe('Dictionarry tiers', () => {
  function dictionarryRank(title: string, profile: string) {
    const parsed = parseReleaseName(title);
    const content = classifyContent(parsed, [row(title)]);
    return rankRelease(dictionarryTiers(dictionarrySnapshot, profile), title, parsed, content);
  }

  it.each([
    ['Some.Movie.2024.1080p.BluRay.x264-DON', '1080p Quality', '1080p T1'],
    ['Some.Movie.2024.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX', '1080p Quality', 'WEB T1'],
    ['Some.Show.S01.1080p.WEB-DL.DDP5.1.H.264-NTb', '1080p Quality', 'WEB T1'],
    ['Some.Movie.2024.1080p.BluRay.x264-YIFY', '1080p Quality', 'Banned'],
    ['Some.Movie.2024.2160p.UHD.BluRay.x265-SPHD', '2160p Quality', '2160p T4'],
  ])('%s with %s → %s', (title, profile, label) => {
    expect(dictionarryRank(title, profile)?.label).toBe(label);
  });

  it('scores by the chosen profile and names it', () => {
    const title = 'Some.Movie.2024.2160p.UHD.BluRay.x265-SPHD';
    expect(dictionarryRank(title, '1080p Quality')).toBeNull();
    const ranked = dictionarryRank(title, '2160p Quality');
    expect(ranked?.source).toBe('Dictionarry 2160p Quality');
    expect(ranked!.score).toBeGreaterThan(
      dictionarryRank('Some.Movie.2024.1080p.BluRay.x264-DON', '2160p Quality')!.score,
    );
  });

  it('marks banned groups as negative', () => {
    expect(
      dictionarryRank('Some.Movie.2024.1080p.BluRay.x264-YIFY', '1080p Quality')!.score,
    ).toBeLessThan(0);
  });

  it('falls back to the default profile for an unknown name', () => {
    expect(dictionarryTiers(dictionarrySnapshot, 'Gone').name).toBe('Dictionarry 1080p Quality');
  });
});
