/**
 * TRaSH Guides release-group tiers, scored the way Radarr and Sonarr score custom formats.
 * The format data lives in formats.generated.ts (scripts/update-trash-formats.mjs).
 */
import type { ParsedRelease } from '../../parser/types.js';
import type { Result } from '../../contracts/search.js';
import { isDatedTvSlice, isMovieSlice } from '../matching/release-key.js';

export type TrashSpec = {
  kind: 'source' | 'resolution' | 'modifier' | 'group' | 'title' | 'releaseType';
  value: number | string;
  negate?: boolean;
  required?: boolean;
};
export type TrashFormat = { name: string; score: number; specs: TrashSpec[] };
type TrashProfiles = { standard: TrashFormat[]; anime: TrashFormat[] };
export type TrashSnapshot = {
  /** Shown in tooltips; TRaSH when absent. */
  name?: string;
  commit: string;
  date: string;
  radarr: TrashProfiles;
  sonarr: TrashProfiles;
};

export type ContentKind = 'movie' | 'series';
export type ContentType = { kind: ContentKind; anime: boolean };
/** What the search itself says about the title (from a Sonarr or Radarr selection). */
export type ContentHint = { kind?: ContentKind; anime?: boolean };

export type TrashRank = {
  score: number;
  /** Short badge text such as `WEB T1`, `BD T3` or `LQ`. */
  label: string;
  /** TRaSH format names that matched, highest absolute score first. */
  formats: string[];
  content: ContentType;
  /** `TRaSH` or `Dictionarry 1080p Quality`. */
  source: string;
};

const ANIME_CATEGORY = 5070;
/** `[SubsPlease] Show - 05`: a leading bracketed group is anime naming. */
const LEADING_BRACKET_GROUP = /^\s*\[[^\]\s][^\]]*\]\s*\S/;

function categoryIds(rows: readonly Result[]): number[] {
  return rows.flatMap((row) => (row.categories ?? []).map((category) => category.id));
}

/** Movie or series, and whether it is anime: release name first, then the search, then categories. */
export function classifyContent(
  parsed: ParsedRelease,
  rows: readonly Result[],
  hint: ContentHint = {},
): ContentType {
  const ids = categoryIds(rows);
  const anime =
    Boolean(hint.anime) ||
    ids.includes(ANIME_CATEGORY) ||
    rows.some((row) =>
      (row.categories ?? []).some((category) => /\banime\b/i.test(category.name)),
    ) ||
    rows.some((row) => LEADING_BRACKET_GROUP.test(row.title));

  let kind: ContentKind | undefined;
  if (isMovieSlice(parsed)) kind = 'movie';
  else if (
    parsed.isPack ||
    parsed.season != null ||
    parsed.episode != null ||
    isDatedTvSlice(parsed)
  )
    kind = 'series';
  kind ??= hint.kind;
  if (!kind) {
    const movies = ids.some((id) => Math.floor(id / 1000) === 2);
    const tv = ids.some((id) => Math.floor(id / 1000) === 5);
    if (movies !== tv) kind = movies ? 'movie' : 'series';
  }
  return { kind: kind ?? (parsed.releaseYear != null ? 'movie' : 'series'), anime };
}

/** Films also need the same year. Series names parse without one, so series share by title. */
function showKey(parsed: ParsedRelease, kind: ContentKind): string | null {
  return parsed.titleSlug && JSON.stringify([kind, parsed.titleSlug, parsed.releaseYear]);
}

/** Shows that any result marks as anime; trackers categorise the same show differently. */
export function animeShows(
  parsedByRow: ReadonlyMap<Result, ParsedRelease>,
  hint: ContentHint = {},
): ReadonlySet<string> {
  const shows = new Set<string>();
  for (const [row, parsed] of parsedByRow) {
    const content = classifyContent(parsed, [row], hint);
    const key = content.anime && showKey(parsed, content.kind);
    if (key) shows.add(key);
  }
  return shows;
}

/** `classifyContent`, with anime decided for the whole show. */
export function classifyShowContent(
  parsed: ParsedRelease,
  rows: readonly Result[],
  hint: ContentHint,
  shows: ReadonlySet<string>,
): ContentType {
  const content = classifyContent(parsed, rows, hint);
  const key = showKey(parsed, content.kind);
  return { ...content, anime: content.anime || (key !== null && shows.has(key)) };
}

/** Anime names often say `BD` where scene names say `BluRay`; Arr reads both as Blu-ray. */
const BD_TAG = /[\s[(._-]BD(?:rip)?[\s\])._-]/i;

function sourceOf(parsed: ParsedRelease, title: string): ParsedRelease['source'] {
  return parsed.source ?? (BD_TAG.test(title) ? 'BLURAY' : null);
}

/** Radarr `Source`: DVD 5, TV 6, WEBDL 7, WEBRIP 8, BLURAY 9. */
function radarrSource(source: ParsedRelease['source']): number {
  switch (source) {
    case 'WEB-DL':
    case 'WEB':
      return 7;
    case 'WEBRIP':
    case 'HDRIP':
      return 8;
    case 'BLURAY':
    case 'BDRIP':
      return 9;
    case 'DVD':
    case 'DVDRIP':
      return 5;
    default:
      // Radarr reads a name with only a resolution as HDTV.
      return 6;
  }
}

/** Sonarr `QualitySource`: Television 1, Web 3, WebRip 4, DVD 5, Bluray 6, BlurayRaw 7. */
function sonarrSource(source: ParsedRelease['source'], parsed: ParsedRelease): number {
  switch (source) {
    case 'WEB-DL':
    case 'WEB':
      return 3;
    case 'WEBRIP':
    case 'HDRIP':
      return 4;
    case 'BLURAY':
      return parsed.treatment === 'remux' ? 7 : 6;
    case 'BDRIP':
      return 6;
    case 'DVD':
    case 'DVDRIP':
      return 5;
    default:
      // Sonarr reads `[Group] Show - 05 (1080p)` as HDTV; TRaSH's anime web tiers count on that.
      return 1;
  }
}

/** Radarr `Modifier`: BRDISK 4, REMUX 5. */
function radarrModifier(parsed: ParsedRelease): number {
  if (parsed.treatment === 'remux') return 5;
  if (parsed.treatment === 'full_disc') return 4;
  return 0;
}

/** Sonarr `ReleaseType`: SingleEpisode 1, MultiEpisode 2, SeasonPack 3. */
function sonarrReleaseType(parsed: ParsedRelease): number {
  if (parsed.episode == null) return parsed.isPack ? 3 : 0;
  return parsed.episodeEnd != null && parsed.episodeEnd !== parsed.episode ? 2 : 1;
}

type Release = {
  title: string;
  group: string | null;
  source: number;
  resolution: number;
  modifier: number;
  releaseType: number;
};

const patterns = new Map<string, RegExp>();
function pattern(value: string): RegExp {
  let compiled = patterns.get(value);
  if (!compiled) {
    compiled = new RegExp(value, 'i');
    patterns.set(value, compiled);
  }
  return compiled;
}

function specMatches(spec: TrashSpec, release: Release): boolean {
  let hit: boolean;
  switch (spec.kind) {
    case 'source':
      hit = release.source === spec.value;
      break;
    case 'resolution':
      hit = release.resolution === spec.value;
      break;
    case 'modifier':
      hit = release.modifier === spec.value;
      break;
    case 'releaseType':
      hit = release.releaseType === spec.value;
      break;
    case 'group':
      hit = release.group !== null && pattern(String(spec.value)).test(release.group);
      break;
    case 'title':
      hit = pattern(String(spec.value)).test(release.title);
      break;
  }
  return spec.negate ? !hit : hit;
}

/**
 * Arr semantics: every required spec must match, and each kind of spec present
 * needs at least one match.
 */
export function formatMatches(format: TrashFormat, release: Release): boolean {
  const kinds = new Map<TrashSpec['kind'], boolean>();
  for (const spec of format.specs) {
    const hit = specMatches(spec, release);
    if (spec.required && !hit) return false;
    kinds.set(spec.kind, (kinds.get(spec.kind) ?? false) || hit);
  }
  return [...kinds.values()].every(Boolean);
}

const FAMILIES: [RegExp, string][] = [
  [/remux/i, 'Remux'],
  [/prores/i, 'ProRes'],
  [/^UHD Bluray$/i, 'UHD'],
  [/bluray|\bBD\b/i, 'BD'],
  [/\bweb/i, 'WEB'],
  [/HDTV/i, 'HDTV'],
  [/SDTV/i, 'SDTV'],
  [/DVD/i, 'DVD'],
  [/^(\d{3,4}p)\b/i, '$1'],
];

/**
 * Badge text for a format name. TRaSH: `WEB Tier 01` → `WEB T1`, `Anime BD Tier 03` → `BD T3`,
 * `LQ (Release Title)` → `LQ`. Dictionarry: `1080p Quality Tier 2` → `1080p T2`,
 * `WEB-DL TV Tier 1` → `WEB T1`, `Banned Groups` → `Banned`.
 */
export function shortLabel(name: string): string {
  const tier = name.match(/\bTier\s+0*(\d+)/i);
  if (tier) {
    const family = name
      .slice(0, tier.index)
      .replace(/^Anime\s+/i, '')
      .trim();
    for (const [test, label] of FAMILIES) {
      const match = family.match(test);
      if (match) return `${label.replace('$1', match[1] ?? '')} T${tier[1]}`;
    }
    return `${family} T${tier[1]}`;
  }
  if (/\bLQ\b/i.test(name)) return 'LQ';
  if (/^Banned\b/i.test(name)) return 'Banned';
  return name.replace(/^Anime\s+/i, '');
}

/** Scores one release against the TRaSH profile for its content type. Null when nothing matches. */
export function rankRelease(
  snapshot: TrashSnapshot,
  title: string,
  parsed: ParsedRelease,
  content: ContentType,
): TrashRank | null {
  const app = content.kind === 'movie' ? 'radarr' : 'sonarr';
  const formats = snapshot[app][content.anime ? 'anime' : 'standard'];
  const source = sourceOf(parsed, title);
  const release: Release = {
    title,
    group: parsed.group,
    source: app === 'radarr' ? radarrSource(source) : sonarrSource(source, parsed),
    resolution: Number.parseInt(parsed.resolution ?? '', 10) || 0,
    modifier: radarrModifier(parsed),
    releaseType: sonarrReleaseType(parsed),
  };
  const matched = formats
    .filter((format) => formatMatches(format, release))
    .sort((left, right) => Math.abs(right.score) - Math.abs(left.score));
  if (!matched.length) return null;
  return {
    score: matched.reduce((total, format) => total + format.score, 0),
    label: shortLabel(matched[0]!.name),
    formats: matched.map((format) => format.name),
    content,
    source: snapshot.name ?? 'TRaSH',
  };
}

/**
 * Anime is released by anime groups and by general WEB groups, and each TRaSH profile lists only
 * its own. So anime takes the better of its two scores, unless the anime profile rejects the
 * group. Using one profile per release would compare scores from different scales.
 */
export function rankShowRelease(
  snapshot: TrashSnapshot,
  title: string,
  parsed: ParsedRelease,
  content: ContentType,
): TrashRank | null {
  const rank = rankRelease(snapshot, title, parsed, content);
  if (!content.anime || (rank && rank.score < 0)) return rank;
  const standard = rankRelease(snapshot, title, parsed, { ...content, anime: false });
  return standard && (!rank || standard.score > rank.score) ? standard : rank;
}
