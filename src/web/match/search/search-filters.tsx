import { Check, ListFilter, X } from 'lucide-react';
import type { RefObject } from 'react';
import { matchesResultCategories, type Result } from '../../../domain/matching/group';
import { isDatedTvSlice, isEpisodeSlice, isMovieSlice } from '../../../domain/matching/release-key';
import type { ParsedRelease } from '../../../parser/types.js';
import { Button } from '../../components/ui/button';
import { CategorySymbol, cycleTriStateCategory } from '../settings/indexers/indexers-settings';

export type SearchFilterState = {
  resolutions: string[];
  sources: string[];
  releaseTypes: string[];
  resultIncludes: string[];
  resultExcludes: string[];
  textFilter: string;
};

export type TextFilterToken = {
  raw: string;
  term: string;
  label: string;
  exclude: boolean;
  prefix: '-' | '!' | '';
};

export type ActiveFilterPill = {
  key: string;
  label: string;
  kind: 'include' | 'exclude' | 'filter';
  ariaLabel: string;
  onRemove: () => void;
};

export type FilterActions = {
  setTextFilter: (updater: string | ((prev: string) => string)) => void;
  setResolutions: (updater: string[] | ((prev: string[]) => string[])) => void;
  setSources: (updater: string[] | ((prev: string[]) => string[])) => void;
  setReleaseTypes: (updater: string[] | ((prev: string[]) => string[])) => void;
  setResultIncludes: (updater: string[] | ((prev: string[]) => string[])) => void;
  setResultExcludes: (updater: string[] | ((prev: string[]) => string[])) => void;
};

const RESULT_CATEGORIES = [
  'Movies',
  'TV',
  'Audio',
  'Books',
  'Console',
  'PC',
  'Adult',
  'Other',
  'Unknown',
] as const;

const STANDARD_RESOLUTIONS = ['480p', '576p', '720p', '1080p', '1080i', '2160p', '4320p'];
const STANDARD_SOURCES = ['WEB-DL', 'WEBRIP', 'BLURAY', 'HDTV'];

const ENCODER_SEARCH_TOKENS: Readonly<Record<string, readonly string[]>> = {
  H265: ['h265', 'hevc', 'h.265'],
  X265: ['x265', 'h265', 'hevc'],
  H264: ['h264', 'avc', 'h.264'],
  X264: ['x264', 'h264'],
  VC1: ['vc1', 'vc-1'],
  MPEG2: ['mpeg2', 'mpeg-2'],
  AV1: ['av1'],
  XVID: ['xvid'],
};

const HDR_SEARCH_TOKENS: Readonly<Record<string, readonly string[]>> = {
  'DV.HDR10+': ['dv.hdr10+', 'dv', 'dovi', 'dolby vision', 'hdr10+', 'hdr10', 'hdr'],
  'DV.HDR': ['dv.hdr', 'dv', 'dovi', 'dolby vision', 'hdr'],
  DV: ['dv', 'dovi', 'dolby vision'],
  'HDR10+': ['hdr10+', 'hdr10', 'hdr'],
  HDR10: ['hdr10', 'hdr'],
  HDR: ['hdr'],
  HLG: ['hlg'],
};

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  BLURAY: 'BluRay',
  WEBRIP: 'WEBRip',
};

const RELEASE_TYPE_LABELS: Readonly<Record<string, string>> = {
  pack: 'Packs',
  episode: 'Episodes',
  movie: 'Movies',
};

function formatSourceLabel(value: string): string {
  return SOURCE_LABELS[value] ?? value;
}

function formatReleaseTypeLabel(value: string): string {
  return RELEASE_TYPE_LABELS[value] ?? value;
}

function toggleFilterValue(values: string[], value: string): string[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

function matchesReleaseTypeFilter(parsed: ParsedRelease, releaseType: string): boolean {
  if (releaseType === 'pack') return parsed.isPack;
  if (releaseType === 'episode') return isEpisodeSlice(parsed) || isDatedTvSlice(parsed);
  return isMovieSlice(parsed);
}

function tokenizeTextFilter(input: string): TextFilterToken[] {
  const tokens: TextFilterToken[] = [];
  let index = 0;

  while (index < input.length) {
    while (index < input.length && /\s/.test(input[index]!)) {
      index += 1;
    }
    if (index >= input.length) break;

    const start = index;
    let prefix: '-' | '!' | '' = '';
    if (input[index] === '-' || input[index] === '!') {
      prefix = input[index] as '-' | '!';
      index += 1;
    }

    let label = '';
    if (input[index] === '"') {
      index += 1;
      const phraseStart = index;
      while (index < input.length && input[index] !== '"') {
        index += 1;
      }
      label = input.slice(phraseStart, index);
      if (input[index] === '"') {
        index += 1;
      }
    } else {
      const wordStart = index;
      while (index < input.length && !/\s/.test(input[index]!)) {
        index += 1;
      }
      label = input.slice(wordStart, index);
    }

    const trimmed = label.trim();
    if (!trimmed) continue;

    tokens.push({
      raw: input.slice(start, index),
      term: trimmed.toLowerCase(),
      label: trimmed,
      exclude: prefix !== '',
      prefix,
    });
  }

  return tokens;
}

export function parseTextFilterTokens(input: string): TextFilterToken[] {
  const seen = new Set<string>();
  const deduped: TextFilterToken[] = [];

  for (const token of tokenizeTextFilter(input)) {
    const key = `${token.exclude ? '-' : '+'}:${token.term}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(token);
  }

  return deduped;
}

export function removeTextFilterToken(
  input: string,
  target: Pick<TextFilterToken, 'exclude' | 'term'>,
): string {
  return tokenizeTextFilter(input)
    .filter((token) => !(token.exclude === target.exclude && token.term === target.term))
    .map((token) => token.raw)
    .join(' ');
}

function buildSearchableFields(
  row: Result,
  parsed: ParsedRelease,
  trackerNames?: Readonly<Record<number, string>>,
): string[] {
  const fields: string[] = [row.title.toLowerCase(), row.indexer.toLowerCase()];
  const customTrackerName = trackerNames?.[row.indexerId]?.trim();
  if (customTrackerName) {
    fields.push(customTrackerName.toLowerCase());
  }

  const pushOptional = (value: string | null | undefined) => {
    if (value) fields.push(value.toLowerCase());
  };

  pushOptional(parsed.group);
  pushOptional(parsed.normalizedGroup);
  pushOptional(parsed.collective);
  pushOptional(parsed.resolution);
  pushOptional(parsed.source);
  if (parsed.source === 'WEB-DL') fields.push('webdl');
  pushOptional(parsed.webProvider);
  if (parsed.webDelivery === 'web-dl') fields.push('web-dl', 'webdl');
  else if (parsed.webDelivery) fields.push(parsed.webDelivery);

  if (parsed.treatment) {
    fields.push(parsed.treatment);
    if (parsed.treatment === 'full_disc') {
      fields.push('full disc', 'full-disc');
    }
  }

  if (parsed.encoder) {
    const aliases = ENCODER_SEARCH_TOKENS[parsed.encoder];
    if (aliases) fields.push(...aliases);
    else fields.push(parsed.encoder.toLowerCase());
  }

  if (parsed.hdrDv) {
    const aliases = HDR_SEARCH_TOKENS[parsed.hdrDv];
    if (aliases) fields.push(...aliases);
    else fields.push(parsed.hdrDv.toLowerCase());
  }

  return fields;
}

export function matchesTextFilter(
  row: Result,
  parsed: ParsedRelease,
  textFilter: string,
  trackerNames?: Readonly<Record<number, string>>,
): boolean {
  const tokens = parseTextFilterTokens(textFilter);
  if (tokens.length === 0) return true;

  const fields = buildSearchableFields(row, parsed, trackerNames);
  for (const token of tokens) {
    const matched = fields.some((field) => field.includes(token.term));
    if (token.exclude && matched) return false;
    if (!token.exclude && !matched) return false;
  }
  return true;
}

export function matchesSearchResultFilters(
  row: Result,
  parsed: ParsedRelease,
  filters: SearchFilterState,
  trackerNames?: Readonly<Record<number, string>>,
): boolean {
  if (!matchesResultCategories(row, filters.resultIncludes, filters.resultExcludes)) {
    return false;
  }
  if (filters.resolutions.length && !filters.resolutions.includes(parsed.resolution ?? '')) {
    return false;
  }
  if (filters.sources.length && !filters.sources.includes(parsed.source ?? '')) {
    return false;
  }
  if (
    filters.releaseTypes.length &&
    !filters.releaseTypes.some((type) => matchesReleaseTypeFilter(parsed, type))
  ) {
    return false;
  }
  if (filters.textFilter && !matchesTextFilter(row, parsed, filters.textFilter, trackerNames)) {
    return false;
  }
  return true;
}

export function buildActiveFilterPills(
  filters: SearchFilterState,
  actions: FilterActions,
): ActiveFilterPill[] {
  const pills: ActiveFilterPill[] = [];

  for (const category of filters.resultIncludes) {
    pills.push({
      key: `cat-in:${category}`,
      label: category,
      kind: 'include',
      ariaLabel: `Remove included category ${category}`,
      onRemove: () => actions.setResultIncludes((prev) => prev.filter((item) => item !== category)),
    });
  }

  for (const category of filters.resultExcludes) {
    pills.push({
      key: `cat-ex:${category}`,
      label: `-${category}`,
      kind: 'exclude',
      ariaLabel: `Remove excluded category ${category}`,
      onRemove: () => actions.setResultExcludes((prev) => prev.filter((item) => item !== category)),
    });
  }

  for (const resolution of filters.resolutions) {
    pills.push({
      key: `res:${resolution}`,
      label: resolution,
      kind: 'filter',
      ariaLabel: `Remove resolution filter ${resolution}`,
      onRemove: () => actions.setResolutions((prev) => prev.filter((item) => item !== resolution)),
    });
  }

  for (const source of filters.sources) {
    const label = formatSourceLabel(source);
    pills.push({
      key: `src:${source}`,
      label,
      kind: 'filter',
      ariaLabel: `Remove source filter ${label}`,
      onRemove: () => actions.setSources((prev) => prev.filter((item) => item !== source)),
    });
  }

  for (const releaseType of filters.releaseTypes) {
    const label = formatReleaseTypeLabel(releaseType);
    pills.push({
      key: `type:${releaseType}`,
      label,
      kind: 'filter',
      ariaLabel: `Remove release type filter ${label}`,
      onRemove: () =>
        actions.setReleaseTypes((prev) => prev.filter((item) => item !== releaseType)),
    });
  }

  for (const token of parseTextFilterTokens(filters.textFilter)) {
    pills.push({
      key: `text:${token.exclude ? 'ex' : 'in'}:${token.term}`,
      label: token.exclude ? `${token.prefix}${token.label}` : token.label,
      kind: token.exclude ? 'exclude' : 'include',
      ariaLabel: token.exclude
        ? `Remove exclude term ${token.label}`
        : `Remove filter term ${token.label}`,
      onRemove: () => actions.setTextFilter((prev) => removeTextFilterToken(prev, token)),
    });
  }

  return pills;
}

type QuickFilterBarProps = {
  textFilter: string;
  onTextFilterChange: (updater: string | ((prev: string) => string)) => void;
  pills: ActiveFilterPill[];
  onClearAll?: () => void;
};

export function QuickFilterBar({
  textFilter,
  onTextFilterChange,
  pills,
  onClearAll,
}: QuickFilterBarProps) {
  return (
    <div className="results-filter-bar">
      <div className="quick-filter-field">
        <ListFilter size={14} className="quick-filter-icon" aria-hidden="true" />
        <input
          type="text"
          className="quick-filter-input"
          aria-label="Filter results"
          placeholder="Filter results (e.g. 1080p -REMUX !HEVC)"
          value={textFilter}
          onChange={(event) => onTextFilterChange(event.target.value)}
          spellCheck={false}
          autoComplete="off"
          maxLength={200}
        />
        {textFilter && (
          <button
            type="button"
            className="quick-filter-clear"
            aria-label="Clear text filter"
            onClick={() => onTextFilterChange('')}
          >
            <X size={13} />
          </button>
        )}
      </div>

      {pills.length > 0 && (
        <div className="active-filter-pills" role="group" aria-label="Active filters">
          {pills.map((pill) => (
            <button
              key={pill.key}
              type="button"
              className="filter-pill"
              data-kind={pill.kind}
              aria-label={pill.ariaLabel}
              onClick={pill.onRemove}
            >
              <span className="filter-pill-label">{pill.label}</span>
              <X size={12} aria-hidden="true" />
            </button>
          ))}
          {pills.length > 1 && onClearAll && (
            <button type="button" className="filter-pills-clear" onClick={onClearAll}>
              Clear all
            </button>
          )}
        </div>
      )}
    </div>
  );
}

type SearchFilterPopoverProps = {
  panelRef: RefObject<HTMLDivElement | null>;
  excludedTrackerCount: number;
  parsedResolutions: string[];
  sourceOptions: string[];
  textFilter: string;
  setTextFilter: (updater: string | ((prev: string) => string)) => void;
  resolutions: string[];
  setResolutions: (updater: string[] | ((prev: string[]) => string[])) => void;
  sources: string[];
  setSources: (updater: string[] | ((prev: string[]) => string[])) => void;
  releaseTypes: string[];
  setReleaseTypes: (updater: string[] | ((prev: string[]) => string[])) => void;
  resultIncludes: string[];
  setResultIncludes: (updater: string[] | ((prev: string[]) => string[])) => void;
  resultExcludes: string[];
  setResultExcludes: (updater: string[] | ((prev: string[]) => string[])) => void;
  activeFilterCount: number;
  onClose: () => void;
  onReset: () => void;
};

export function SearchFilterPopover({
  panelRef,
  excludedTrackerCount,
  parsedResolutions,
  sourceOptions,
  textFilter,
  setTextFilter,
  resolutions,
  setResolutions,
  sources,
  setSources,
  releaseTypes,
  setReleaseTypes,
  resultIncludes,
  setResultIncludes,
  resultExcludes,
  setResultExcludes,
  activeFilterCount,
  onClose,
  onReset,
}: SearchFilterPopoverProps) {
  const filterSections = [
    {
      label: 'Resolution',
      values: [...new Set([...STANDARD_RESOLUTIONS, ...parsedResolutions])].map((value) => ({
        value,
        label: value,
      })),
      selected: resolutions,
      set: setResolutions,
    },
    {
      label: 'Source',
      values: [...new Set([...STANDARD_SOURCES, ...sourceOptions, ...sources])].map((value) => ({
        value,
        label: formatSourceLabel(value),
      })),
      selected: sources,
      set: setSources,
    },
    {
      label: 'Release type',
      values: [
        { value: 'pack', label: 'Packs' },
        { value: 'episode', label: 'Episodes' },
        { value: 'movie', label: 'Movies' },
      ],
      selected: releaseTypes,
      set: setReleaseTypes,
    },
  ];

  return (
    <div
      ref={panelRef}
      id="search-filters"
      className="filter-popover"
      role="region"
      aria-label="Search filters"
    >
      <div className="filter-heading">
        <span>Filters</span>
        <button aria-label="Close filters" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      {excludedTrackerCount > 0 && (
        <p className="filter-excluded-count">
          {excludedTrackerCount} trackers excluded in Indexers
        </p>
      )}

      <fieldset>
        <legend>Keywords &amp; exclusions</legend>
        <div className="filter-text-field">
          <input
            type="text"
            aria-label="Filter keywords and exclusions"
            placeholder="e.g. 1080p -REMUX !HEVC"
            value={textFilter}
            onChange={(event) => setTextFilter(event.target.value)}
            spellCheck={false}
            autoComplete="off"
            maxLength={200}
          />
          {textFilter && (
            <button
              type="button"
              className="filter-text-clear"
              aria-label="Clear keyword filter"
              onClick={() => setTextFilter('')}
            >
              <X size={13} />
            </button>
          )}
        </div>
        <p className="filter-hint">Prefix terms with - or ! to exclude.</p>
      </fieldset>

      <fieldset>
        <legend>Category</legend>
        <div className="indexer-category-filters result-category-filters">
          {RESULT_CATEGORIES.map((category) => {
            const isExcluded = resultExcludes.includes(category);
            const isIncluded = resultIncludes.includes(category);
            const stateLabel = isExcluded ? 'excluded' : isIncluded ? 'included' : 'neutral';

            return (
              <button
                key={category}
                aria-pressed={isIncluded || isExcluded}
                data-state={isExcluded ? 'exclude' : isIncluded ? 'include' : 'neutral'}
                aria-label={`${category}: ${stateLabel}`}
                onClick={() =>
                  cycleTriStateCategory(
                    category,
                    resultIncludes,
                    resultExcludes,
                    setResultIncludes,
                    setResultExcludes,
                  )
                }
              >
                <span className="category-filter-icon">
                  <CategorySymbol category={category} />
                </span>
                <span className="category-filter-label">{category}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      {filterSections.map((section) => (
        <fieldset key={section.label}>
          <legend>{section.label}</legend>
          <div className="filter-chips">
            {section.values.map((option) => {
              const isSelected = section.selected.includes(option.value);
              return (
                <button
                  key={option.value}
                  aria-pressed={isSelected}
                  onClick={() => section.set(toggleFilterValue(section.selected, option.value))}
                >
                  {isSelected && <Check size={12} />} {option.label}
                </button>
              );
            })}
          </div>
        </fieldset>
      ))}

      <div className="filter-footer">
        <button disabled={!activeFilterCount} onClick={onReset}>
          Reset
        </button>
        <Button size="sm" onClick={onClose}>
          Done
        </Button>
      </div>
    </div>
  );
}

export function SearchLoadingSkeleton() {
  return (
    <section className="search-loading" role="status" aria-label="Searching indexers">
      <div className="search-orbit" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
      <span className="loading-caption">
        Searching indexers<span className="loading-dots">…</span>
      </span>
      <div className="skeleton-results" aria-hidden="true">
        {[0, 1, 2].map((index) => (
          <div className="skeleton-card" key={index} style={{ animationDelay: `${index * 80}ms` }}>
            <div className="skeleton-line skeleton-title" />
            <div className="skeleton-meta">
              <div className="skeleton-line skeleton-badge" />
              <div className="skeleton-line skeleton-size" />
              <div className="skeleton-line skeleton-detail" />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
