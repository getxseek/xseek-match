import { describe, expect, it } from 'vitest';
import { validPreference } from '../src/contracts/preferences';
import type { Result } from '../src/contracts/search';
import { trashSnapshot } from '../src/domain/trash/formats.generated';
import {
  classifyContent,
  formatMatches,
  rankRelease,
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
    const release = { title: 't', group: 'B', source: 9, resolution: 1080, modifier: 0 };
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
  });

  it('stores the toggle as a boolean preference', () => {
    expect(validPreference('xseek-match-trash', 'true')).toBe(true);
    expect(validPreference('xseek-match-trash', '"yes"')).toBe(false);
  });
});
