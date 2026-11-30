import { describe, expect, it } from 'vitest';
import type { Result } from '../src/domain/matching/group.js';
import { parseReleaseName } from '../src/parser/parse-release-name.js';
import {
  buildActiveFilterPills,
  matchesSearchResultFilters,
  matchesTextFilter,
  parseTextFilterTokens,
  removeTextFilterToken,
  type SearchFilterState,
} from '../src/web/match/search/search-filters.js';

function makeResult(overrides: Partial<Result> = {}): Result {
  return {
    guid: 'guid-1',
    title: 'Show.S01E01.1080p.WEB-DL.DDP5.1.H.264-SampleGrp',
    indexerId: 1,
    indexer: 'AlphaTracker',
    size: 2_000_000_000,
    categories: [{ id: 5040, name: 'TV/HD' }],
    ...overrides,
  };
}

function makeFilters(overrides: Partial<SearchFilterState> = {}): SearchFilterState {
  return {
    resolutions: [],
    sources: [],
    releaseTypes: [],
    resultIncludes: [],
    resultExcludes: [],
    textFilter: '',
    ...overrides,
  };
}

describe('parseTextFilterTokens', () => {
  it('parses positive, -exclude, and !exclude terms', () => {
    expect(parseTextFilterTokens('1080p -REMUX !HEVC')).toEqual([
      { raw: '1080p', term: '1080p', label: '1080p', exclude: false, prefix: '' },
      { raw: '-REMUX', term: 'remux', label: 'REMUX', exclude: true, prefix: '-' },
      { raw: '!HEVC', term: 'hevc', label: 'HEVC', exclude: true, prefix: '!' },
    ]);
  });

  it('supports quoted multi-word phrases and ignores standalone prefixes', () => {
    expect(parseTextFilterTokens('-"Dual Audio" "WEB DL" - !')).toEqual([
      { raw: '-"Dual Audio"', term: 'dual audio', label: 'Dual Audio', exclude: true, prefix: '-' },
      { raw: '"WEB DL"', term: 'web dl', label: 'WEB DL', exclude: false, prefix: '' },
    ]);
  });

  it('deduplicates equivalent tokens case-insensitively while keeping opposing polarity', () => {
    expect(parseTextFilterTokens('-REMUX !remux remux')).toEqual([
      { raw: '-REMUX', term: 'remux', label: 'REMUX', exclude: true, prefix: '-' },
      { raw: 'remux', term: 'remux', label: 'remux', exclude: false, prefix: '' },
    ]);
  });

  it('returns empty for whitespace or bare prefixes', () => {
    expect(parseTextFilterTokens('   -   !  ""  ')).toEqual([]);
  });
});

describe('removeTextFilterToken', () => {
  it('removes a single exclude or include token and preserves remaining tokens', () => {
    expect(removeTextFilterToken('1080p -REMUX !HEVC', { exclude: true, term: 'remux' })).toBe(
      '1080p !HEVC',
    );
    expect(removeTextFilterToken('1080p !HEVC', { exclude: false, term: '1080p' })).toBe('!HEVC');
    expect(removeTextFilterToken('!HEVC', { exclude: true, term: 'hevc' })).toBe('');
  });

  it('removes quoted tokens and duplicate occurrences together', () => {
    expect(
      removeTextFilterToken('-"Dual Audio" 1080p -"dual audio"', {
        exclude: true,
        term: 'dual audio',
      }),
    ).toBe('1080p');
  });
});

describe('matchesSearchResultFilters with text & negative filtering', () => {
  it('matches case-insensitively against release title and excludes - / ! terms', () => {
    const webDl = makeResult({ title: 'Movie.2024.1080p.WEB-DL.x264-FLUX' });
    const remux = makeResult({ title: 'Movie.2024.2160p.BluRay.REMUX.HEVC-CiNEPHiLE' });

    const filters = makeFilters({ textFilter: 'movie -REMUX !hevc' });
    expect(matchesSearchResultFilters(webDl, parseReleaseName(webDl.title), filters)).toBe(true);
    expect(matchesSearchResultFilters(remux, parseReleaseName(remux.title), filters)).toBe(false);
  });

  it('matches release group, normalized group, collective, and tracker names', () => {
    const row = makeResult({
      indexerId: 7,
      indexer: 'BetaIndex',
      title: '[SubsPlease] Anime Show - 01 (1080p) [ABC123].mkv',
    });
    const parsed = parseReleaseName(row.title);

    expect(matchesTextFilter(row, parsed, 'subsplease')).toBe(true);
    expect(matchesTextFilter(row, parsed, '-subsplease')).toBe(false);
    expect(matchesTextFilter(row, parsed, 'betaindex')).toBe(true);
    expect(matchesTextFilter(row, parsed, '!betaindex')).toBe(false);
    expect(matchesTextFilter(row, parsed, 'customalias', { 7: 'CustomAlias' })).toBe(true);
    expect(matchesTextFilter(row, parsed, '-customalias', { 7: 'CustomAlias' })).toBe(false);
  });

  it('matches parsed codec aliases such as HEVC for H.265/x265 and AVC for H.264', () => {
    const h265 = makeResult({ title: 'Show.S01E01.1080p.WEB-DL.H.265-NTb' });
    const x265 = makeResult({ title: 'Show.S01E01.1080p.BluRay.x265-MeGusta' });
    const h264 = makeResult({ title: 'Show.S01E01.1080p.BluRay.H.264-NTb' });

    expect(matchesTextFilter(h265, parseReleaseName(h265.title), '!HEVC')).toBe(false);
    expect(matchesTextFilter(x265, parseReleaseName(x265.title), '-HEVC')).toBe(false);
    expect(matchesTextFilter(h264, parseReleaseName(h264.title), '!HEVC')).toBe(true);
    expect(matchesTextFilter(h264, parseReleaseName(h264.title), '-AVC')).toBe(false);
  });

  it('matches parsed source, treatment, and HDR tokens accurately', () => {
    const bdremux = makeResult({ title: 'Film.2024.1080p.BDRemux.AVC-GRP' });
    const dovi = makeResult({ title: 'Film.2024.2160p.WEB-DL.DoVi.HDR10+.H265-GRP' });
    const dvdrip = makeResult({ title: 'Film.2024.DVDRip.XviD-GRP' });

    expect(matchesTextFilter(bdremux, parseReleaseName(bdremux.title), '-remux')).toBe(false);
    expect(matchesTextFilter(bdremux, parseReleaseName(bdremux.title), 'bluray')).toBe(true);
    expect(matchesTextFilter(dovi, parseReleaseName(dovi.title), '!DV')).toBe(false);
    expect(matchesTextFilter(dovi, parseReleaseName(dovi.title), '-HDR')).toBe(false);
    expect(matchesTextFilter(dovi, parseReleaseName(dovi.title), '"dolby vision"')).toBe(true);
    expect(matchesTextFilter(dvdrip, parseReleaseName(dvdrip.title), '-dovi')).toBe(true);
    expect(matchesTextFilter(dvdrip, parseReleaseName(dvdrip.title), '-dvd')).toBe(false);
  });

  it('requires all positive terms to match and ignores bare - / ! while typing', () => {
    const row = makeResult({ title: 'Show.S01.1080p.AMZN.WEB-DL.H264-FLUX' });
    const parsed = parseReleaseName(row.title);

    expect(matchesTextFilter(row, parsed, '1080p webdl flux')).toBe(true);
    expect(matchesTextFilter(row, parsed, '1080p 720p')).toBe(false);
    expect(matchesTextFilter(row, parsed, '- !')).toBe(true);
  });

  it('combines text filtering with structured category, resolution, and source filters', () => {
    const row = makeResult({
      title: 'Show.S01.1080p.WEB-DL.H264-FLUX',
      categories: [{ id: 5040, name: 'TV/HD' }],
    });
    const parsed = parseReleaseName(row.title);

    expect(
      matchesSearchResultFilters(
        row,
        parsed,
        makeFilters({
          resolutions: ['1080p'],
          sources: ['WEB-DL'],
          resultIncludes: ['TV'],
          textFilter: 'flux -hevc',
        }),
      ),
    ).toBe(true);

    expect(
      matchesSearchResultFilters(
        row,
        parsed,
        makeFilters({
          resolutions: ['1080p'],
          textFilter: '-flux',
        }),
      ),
    ).toBe(false);
  });
});

describe('buildActiveFilterPills', () => {
  it('builds pills for structured and text filters and removes individual items', () => {
    let state = makeFilters({
      resultIncludes: ['TV'],
      resultExcludes: ['Adult'],
      resolutions: ['1080p'],
      sources: ['BLURAY'],
      releaseTypes: ['pack'],
      textFilter: 'NTb -REMUX !HEVC',
    });

    const applyUpdater = <T>(current: T, updater: T | ((prev: T) => T)): T =>
      typeof updater === 'function' ? (updater as (prev: T) => T)(current) : updater;

    const actions = {
      setTextFilter: (updater: string | ((prev: string) => string)) => {
        state = { ...state, textFilter: applyUpdater(state.textFilter, updater) };
      },
      setResolutions: (updater: string[] | ((prev: string[]) => string[])) => {
        state = { ...state, resolutions: applyUpdater(state.resolutions, updater) };
      },
      setSources: (updater: string[] | ((prev: string[]) => string[])) => {
        state = { ...state, sources: applyUpdater(state.sources, updater) };
      },
      setReleaseTypes: (updater: string[] | ((prev: string[]) => string[])) => {
        state = { ...state, releaseTypes: applyUpdater(state.releaseTypes, updater) };
      },
      setResultIncludes: (updater: string[] | ((prev: string[]) => string[])) => {
        state = { ...state, resultIncludes: applyUpdater(state.resultIncludes, updater) };
      },
      setResultExcludes: (updater: string[] | ((prev: string[]) => string[])) => {
        state = { ...state, resultExcludes: applyUpdater(state.resultExcludes, updater) };
      },
    };

    const pills = buildActiveFilterPills(state, actions);
    expect(pills.map((pill) => ({ label: pill.label, kind: pill.kind }))).toEqual([
      { label: 'TV', kind: 'include' },
      { label: '-Adult', kind: 'exclude' },
      { label: '1080p', kind: 'filter' },
      { label: 'BluRay', kind: 'filter' },
      { label: 'Packs', kind: 'filter' },
      { label: 'NTb', kind: 'include' },
      { label: '-REMUX', kind: 'exclude' },
      { label: '!HEVC', kind: 'exclude' },
    ]);

    pills.find((pill) => pill.label === '-REMUX')!.onRemove();
    pills.find((pill) => pill.label === 'BluRay')!.onRemove();
    pills.find((pill) => pill.label === '-Adult')!.onRemove();

    expect(state.textFilter).toBe('NTb !HEVC');
    expect(state.sources).toEqual([]);
    expect(state.resultExcludes).toEqual([]);
  });
});
