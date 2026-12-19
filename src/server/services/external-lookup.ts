import { isIP } from 'node:net';
import type { IntegrationKind } from '../../integration-capabilities.js';
import { posterUrl } from '../lib/media-titles.js';
import { blockedAddress } from '../lib/safe-url.js';
import type { ArrLookupResult } from './arr-lookup.js';
import { readJson, UpstreamPolicy } from './upstream-policy.js';

export type ExternalLookupTarget = 'sonarr' | 'radarr' | 'all';

export type ExternalLookupRow = ArrLookupResult & { aliases: string[] };

export type ExternalLookupResult = {
  results: ExternalLookupRow[];
  providers: string[];
  failed: boolean;
};

export type ParsedExternalQuery =
  | { kind: 'imdb'; id: string }
  | { kind: 'tmdb'; id: number }
  | { kind: 'tvdb'; id: number }
  | { kind: 'text'; query: string };

export interface ExternalLookupOptions {
  env?: Record<string, string | undefined>;
  upstream?: UpstreamPolicy;
  timeoutMs?: number;
  baseUrls?: {
    imdb?: string;
    tmdb?: string;
    tvdb?: string;
  };
}

const IMDB_BASE = 'https://v3.sg.media-imdb.com';
const TMDB_BASE = 'https://api.themoviedb.org';
const TVDB_BASE = 'https://api4.thetvdb.com';

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'v3.sg.media-imdb.com',
  'api.themoviedb.org',
  'api4.thetvdb.com',
]);

const MAX_LOOKUP_ROWS = 20;
const MAX_TITLE_LENGTH = 200;
const MAX_RESPONSE_BYTES = 1_048_576;
const DEFAULT_TIMEOUT_MS = 10_000;
const TVDB_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const IMDB_ID = /^tt\d{1,12}$/;
const DIRECT_IMDB = /^tt\d{1,12}$/i;
const DIRECT_TMDB = /^tmdb:(\d{1,10})$/i;
const DIRECT_TVDB = /^tvdb:(\d{1,10})$/i;
const TMDB_POSTER_PATH = /^\/[A-Za-z0-9._-]+$/;

const IMDB_TV_QIDS = new Set(['tvseries', 'tvminiseries', 'tvspecial']);
const IMDB_MOVIE_QIDS = new Set(['movie', 'tvmovie', 'short', 'video']);

/** Parses direct ID prefixes (`tt...`, `tmdb:123`, `tvdb:123`) or falls back to a text query. */
export function parseExternalQuery(input: string): ParsedExternalQuery {
  const trimmed = input.trim();
  if (DIRECT_IMDB.test(trimmed)) {
    return { kind: 'imdb', id: trimmed.toLowerCase() };
  }
  const tmdbMatch = trimmed.match(DIRECT_TMDB);
  if (tmdbMatch) {
    const id = Number(tmdbMatch[1]);
    if (Number.isSafeInteger(id) && id >= 1 && id <= 2_147_483_647) {
      return { kind: 'tmdb', id };
    }
  }
  const tvdbMatch = trimmed.match(DIRECT_TVDB);
  if (tvdbMatch) {
    const id = Number(tvdbMatch[1]);
    if (Number.isSafeInteger(id) && id >= 1 && id <= 2_147_483_647) {
      return { kind: 'tvdb', id };
    }
  }
  return { kind: 'text', query: trimmed };
}

function parsePositiveId(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647 ? value : undefined;
  }
  if (typeof value === 'string') {
    const match = value.trim().match(/^(?:series-|movie-)?(\d{1,10})$/);
    if (!match) return undefined;
    const parsed = Number(match[1]);
    return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 2_147_483_647
      ? parsed
      : undefined;
  }
  return undefined;
}

function parseYear(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1888 && value <= 2100 ? value : null;
  }
  if (typeof value === 'string') {
    const match = value.trim().match(/^(\d{4})/);
    if (!match) return null;
    const year = Number(match[1]);
    return Number.isInteger(year) && year >= 1888 && year <= 2100 ? year : null;
  }
  return null;
}

function distinctTitle(candidate: unknown, primary: string): string | undefined {
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim().slice(0, MAX_TITLE_LENGTH);
  if (!trimmed || trimmed.toLowerCase() === primary.trim().toLowerCase()) return undefined;
  return trimmed;
}

function assertSafeExternalUrl(url: URL, allowedHosts: ReadonlySet<string>): void {
  if (url.username || url.password) {
    throw new Error('External lookup URL must not contain credentials.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host) && blockedAddress(host)) {
    throw new Error('Blocked external lookup destination.');
  }
  if (!allowedHosts.has(host)) {
    throw new Error('Unexpected external lookup host.');
  }
  if (allowedHosts === ALLOWED_EXTERNAL_HOSTS && url.protocol !== 'https:') {
    throw new Error('External lookup requires HTTPS.');
  }
}

function normalizeTvdbPoster(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const trimmed = value.trim();
  const candidate = trimmed.startsWith('/') ? `https://artworks.thetvdb.com${trimmed}` : trimmed;
  return posterUrl(candidate);
}

function normalizeTmdbPoster(posterPath: unknown): string | undefined {
  if (typeof posterPath !== 'string' || !TMDB_POSTER_PATH.test(posterPath)) return undefined;
  return posterUrl(`https://image.tmdb.org/t/p/original${posterPath}`);
}

function imdbMediaKind(row: any): IntegrationKind | undefined {
  const qid = typeof row.qid === 'string' ? row.qid.trim().toLowerCase() : '';
  if (IMDB_TV_QIDS.has(qid)) return 'sonarr';
  if (IMDB_MOVIE_QIDS.has(qid)) return 'radarr';
  if (qid) return undefined;

  const q = typeof row.q === 'string' ? row.q.trim().toLowerCase() : '';
  if (/tv\s*(?:series|mini|special)/.test(q)) return 'sonarr';
  if (/^(?:feature|tv movie|short|video)$/.test(q)) return 'radarr';
  return undefined;
}

/** Normalizes IMDb suggestion payloads (`v3.sg.media-imdb.com/suggestion`). */
export function normalizeImdbSuggestions(
  data: unknown,
  target: ExternalLookupTarget,
): ExternalLookupRow[] {
  const rows = (data as { d?: unknown })?.d;
  if (!Array.isArray(rows)) return [];

  const results: ExternalLookupRow[] = [];
  for (const row of rows.slice(0, MAX_LOOKUP_ROWS)) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, any>;
    if (typeof item.id !== 'string' || !IMDB_ID.test(item.id)) continue;
    if (typeof item.l !== 'string' || !item.l.trim()) continue;

    const kind = imdbMediaKind(item);
    if (!kind) continue;
    if (target !== 'all' && kind !== target) continue;

    const title = item.l.trim().slice(0, MAX_TITLE_LENGTH);
    results.push({
      key: `imdb:${item.id}`,
      title,
      originalTitle: undefined,
      year: parseYear(item.y),
      kind,
      id: 0,
      source: 'IMDb',
      imdb: item.id,
      poster: posterUrl(item.i?.imageUrl),
      seasons: [],
      aliases: [],
      fallback: true,
    });
  }
  return results;
}

function tmdbSeasons(row: any): number[] {
  if (!Array.isArray(row?.seasons)) return [];
  const numbers = row.seasons
    .map((season: any) => season?.season_number)
    .filter((num: unknown) => Number.isSafeInteger(num) && Number(num) > 0) as number[];
  return [...new Set(numbers)].sort((a, b) => a - b).slice(0, 100);
}

/** Normalizes a single TMDB movie or TV record into `ExternalLookupRow`. */
export function normalizeTmdbRow(
  row: unknown,
  kind: IntegrationKind,
  overrides?: { tvdbId?: number; imdb?: string },
): ExternalLookupRow | undefined {
  if (!row || typeof row !== 'object') return undefined;
  const item = row as Record<string, any>;
  const tmdbId = parsePositiveId(item.id);
  const rawTitle = kind === 'sonarr' ? item.name : item.title;
  if (!tmdbId || typeof rawTitle !== 'string' || !rawTitle.trim()) return undefined;

  const title = rawTitle.trim().slice(0, MAX_TITLE_LENGTH);
  const originalRaw = kind === 'sonarr' ? item.original_name : item.original_title;
  const dateRaw = kind === 'sonarr' ? item.first_air_date : item.release_date;
  const externalIds =
    item.external_ids && typeof item.external_ids === 'object' ? item.external_ids : undefined;

  const rawImdb =
    overrides?.imdb ||
    (typeof externalIds?.imdb_id === 'string'
      ? externalIds.imdb_id
      : typeof item.imdb_id === 'string'
        ? item.imdb_id
        : undefined);
  const imdb = rawImdb && IMDB_ID.test(rawImdb) ? rawImdb : undefined;
  const tvdbId =
    kind === 'sonarr' ? (overrides?.tvdbId ?? parsePositiveId(externalIds?.tvdb_id)) || 0 : 0;

  const primaryId = kind === 'sonarr' ? tvdbId : tmdbId;
  const key =
    kind === 'sonarr'
      ? tvdbId > 0
        ? `sonarr:${tvdbId}`
        : `tmdb:tv:${tmdbId}`
      : `radarr:${tmdbId}`;

  return {
    key,
    title,
    originalTitle: distinctTitle(originalRaw, title),
    year: parseYear(dateRaw),
    kind,
    id: primaryId,
    source: 'TMDB',
    imdb,
    poster: normalizeTmdbPoster(item.poster_path),
    seasons: kind === 'sonarr' ? tmdbSeasons(item) : [],
    aliases: [],
    tmdbId,
    fallback: true,
  };
}

function tvdbRemoteIds(row: any): { imdb?: string; tmdbId?: number } {
  const list = Array.isArray(row?.remote_ids)
    ? row.remote_ids
    : Array.isArray(row?.remoteIds)
      ? row.remoteIds
      : [];
  let imdb: string | undefined;
  let tmdbId: number | undefined;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const idValue = typeof entry.id === 'string' ? entry.id.trim() : '';
    const sourceName = typeof entry.sourceName === 'string' ? entry.sourceName.toLowerCase() : '';
    if (!imdb && IMDB_ID.test(idValue)) {
      imdb = idValue;
    } else if (
      !tmdbId &&
      (entry.type === 12 || sourceName.includes('themoviedb') || sourceName === 'tmdb')
    ) {
      tmdbId = parsePositiveId(idValue);
    }
  }
  return { imdb, tmdbId };
}

function tvdbAliases(row: any): string[] {
  if (!Array.isArray(row?.aliases)) return [];
  const names = row.aliases
    .map((entry: any) => (typeof entry === 'string' ? entry : entry?.name))
    .filter(
      (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0,
    )
    .map((value: string) => value.trim().slice(0, MAX_TITLE_LENGTH));
  return [...new Set<string>(names)].slice(0, 30);
}

function tvdbSeasons(row: any): number[] {
  if (!Array.isArray(row?.seasons)) return [];
  const official = row.seasons.filter(
    (season: any) => !season?.type || season.type?.id === 1 || season.type?.type === 'official',
  );
  const pool = official.length ? official : row.seasons;
  const numbers = pool
    .map((season: any) => season?.number)
    .filter((num: unknown) => Number.isSafeInteger(num) && Number(num) > 0) as number[];
  return [...new Set(numbers)].sort((a, b) => a - b).slice(0, 100);
}

/** Normalizes a TVDB v4 search or extended series/movie record into `ExternalLookupRow`. */
export function normalizeTvdbRow(
  row: unknown,
  forcedKind?: IntegrationKind,
): ExternalLookupRow | undefined {
  if (!row || typeof row !== 'object') return undefined;
  const item = row as Record<string, any>;

  const rawType = typeof item.type === 'string' ? item.type.toLowerCase() : '';
  const kind: IntegrationKind | undefined =
    forcedKind ?? (rawType === 'series' ? 'sonarr' : rawType === 'movie' ? 'radarr' : undefined);
  if (!kind) return undefined;

  const tvdbId = parsePositiveId(item.tvdb_id ?? item.id);
  const rawTitle =
    (typeof item.translations?.eng === 'string' && item.translations.eng.trim()) ||
    (typeof item.name === 'string' && item.name.trim()) ||
    (typeof item.title === 'string' && item.title.trim()) ||
    '';
  if (!tvdbId || !rawTitle) return undefined;

  const title = rawTitle.slice(0, MAX_TITLE_LENGTH);
  const { imdb, tmdbId } = tvdbRemoteIds(item);
  const primaryId = kind === 'sonarr' ? tvdbId : (tmdbId ?? 0);
  const key =
    kind === 'sonarr' ? `sonarr:${tvdbId}` : tmdbId ? `radarr:${tmdbId}` : `tvdb:movie:${tvdbId}`;

  return {
    key,
    title,
    originalTitle: distinctTitle(item.name, title),
    year: parseYear(item.year ?? item.first_air_time ?? item.firstAired),
    kind,
    id: primaryId,
    source: 'TVDB',
    imdb,
    poster: normalizeTvdbPoster(item.image_url ?? item.image ?? item.thumbnail),
    seasons: kind === 'sonarr' ? tvdbSeasons(item) : [],
    aliases: tvdbAliases(item),
    ...(tmdbId ? { tmdbId } : {}),
    fallback: true,
  };
}

function mergeExternalRows(rows: ExternalLookupRow[]): ExternalLookupRow[] {
  const byKey = new Map<string, ExternalLookupRow>();
  const byImdbKind = new Map<string, ExternalLookupRow>();

  for (const row of rows) {
    const imdbKey = row.imdb ? `${row.kind}:${row.imdb}` : undefined;
    const existing = byKey.get(row.key) ?? (imdbKey ? byImdbKind.get(imdbKey) : undefined);
    if (!existing) {
      const clone = { ...row, aliases: [...row.aliases], seasons: [...row.seasons] };
      byKey.set(row.key, clone);
      if (imdbKey) byImdbKind.set(imdbKey, clone);
      continue;
    }

    if (existing.id === 0 && row.id > 0) existing.id = row.id;
    if (!existing.tmdbId && row.tmdbId) existing.tmdbId = row.tmdbId;
    if (!existing.imdb && row.imdb) existing.imdb = row.imdb;
    if (!existing.poster && row.poster) existing.poster = row.poster;
    if (!existing.originalTitle && row.originalTitle) existing.originalTitle = row.originalTitle;
    if (existing.year === null && row.year !== null) existing.year = row.year;
    if (existing.seasons.length === 0 && row.seasons.length > 0)
      existing.seasons = [...row.seasons];
    existing.aliases = [...new Set([...existing.aliases, ...row.aliases])];
    if (!existing.source.split(' · ').includes(row.source)) {
      existing.source = `${existing.source} · ${row.source}`;
    }
    if (existing.key.startsWith('imdb:') && !row.key.startsWith('imdb:')) {
      byKey.delete(existing.key);
      existing.key = row.key;
      byKey.set(existing.key, existing);
    }
    if (imdbKey) byImdbKind.set(imdbKey, existing);
  }

  return [...byKey.values()].slice(0, MAX_LOOKUP_ROWS);
}

/**
 * Fallback title lookup using public IMDb suggestions (keyless) and optional TMDB/TVDB APIs.
 * Every outbound request runs through `UpstreamPolicy` with strict host allowlisting, timeouts,
 * bounded payloads and SSRF/IP checks.
 */
export class ExternalLookupService {
  private readonly upstream: UpstreamPolicy;
  private readonly tmdbApiKey?: string;
  private readonly tvdbApiKey?: string;
  private readonly timeoutMs: number;
  private readonly imdbBase: string;
  private readonly tmdbBase: string;
  private readonly tvdbBase: string;
  private readonly allowedHosts: ReadonlySet<string>;

  private tvdbToken: { token: string; expiresAt: number } | null = null;
  private tvdbLoginFlight: Promise<string> | undefined;

  constructor(options: ExternalLookupOptions = {}) {
    const env = options.env ?? {};
    this.upstream = options.upstream ?? new UpstreamPolicy();
    this.tmdbApiKey = env.TMDB_API_KEY?.trim() || undefined;
    this.tvdbApiKey = env.TVDB_API_KEY?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.imdbBase = (options.baseUrls?.imdb || IMDB_BASE).replace(/\/$/, '');
    this.tmdbBase = (options.baseUrls?.tmdb || TMDB_BASE).replace(/\/$/, '');
    this.tvdbBase = (options.baseUrls?.tvdb || TVDB_BASE).replace(/\/$/, '');
    this.allowedHosts = options.baseUrls
      ? new Set([
          new URL(this.imdbBase).hostname.replace(/^\[|\]$/g, '').toLowerCase(),
          new URL(this.tmdbBase).hostname.replace(/^\[|\]$/g, '').toLowerCase(),
          new URL(this.tvdbBase).hostname.replace(/^\[|\]$/g, '').toLowerCase(),
        ])
      : ALLOWED_EXTERNAL_HOSTS;
  }

  configuredProviders(): { imdb: boolean; tmdb: boolean; tvdb: boolean } {
    return {
      imdb: true,
      tmdb: Boolean(this.tmdbApiKey),
      tvdb: Boolean(this.tvdbApiKey),
    };
  }

  configKey(): string {
    return `tmdb:${Boolean(this.tmdbApiKey)},tvdb:${Boolean(this.tvdbApiKey)}`;
  }

  async lookup(query: string, target: ExternalLookupTarget): Promise<ExternalLookupResult> {
    const parsed = parseExternalQuery(query);
    const providersUsed = new Set<string>();
    const keyedTasks: Array<{ name: string; run: () => Promise<ExternalLookupRow[]> }> = [];

    if (this.tmdbApiKey) {
      keyedTasks.push({ name: 'TMDB', run: () => this.lookupTmdb(parsed, target) });
    }
    if (this.tvdbApiKey && parsed.kind !== 'tmdb') {
      keyedTasks.push({ name: 'TVDB', run: () => this.lookupTvdb(parsed, target) });
    }

    let keyedFailed = 0;
    const collected: ExternalLookupRow[] = [];

    if (keyedTasks.length > 0) {
      const settled = await Promise.allSettled(keyedTasks.map((task) => task.run()));
      for (let index = 0; index < settled.length; index++) {
        const result = settled[index]!;
        const providerName = keyedTasks[index]!.name;
        if (result.status === 'fulfilled') {
          if (result.value.length > 0) providersUsed.add(providerName);
          collected.push(...result.value);
        } else {
          keyedFailed++;
        }
      }
    }

    const canRunImdb = parsed.kind === 'text' || parsed.kind === 'imdb';
    let imdbFailed = false;
    let imdbAttempted = false;

    if (canRunImdb && collected.length === 0) {
      imdbAttempted = true;
      try {
        const imdbRows = await this.lookupImdb(parsed, target);
        if (imdbRows.length > 0) providersUsed.add('IMDb');
        collected.push(...imdbRows);
      } catch {
        imdbFailed = true;
      }
    }

    const results = mergeExternalRows(collected);
    const allKeyedFailed = keyedTasks.length > 0 && keyedFailed === keyedTasks.length;
    const failed =
      results.length === 0 &&
      (imdbAttempted ? imdbFailed && (keyedTasks.length === 0 || allKeyedFailed) : allKeyedFailed);

    return {
      results,
      providers: [...providersUsed],
      failed,
    };
  }

  private async requestJson(
    urlString: string,
    init: RequestInit & { allowNotFound?: boolean } = {},
  ): Promise<unknown | null> {
    const url = new URL(urlString);
    assertSafeExternalUrl(url, this.allowedHosts);
    const { allowNotFound, ...fetchInit } = init;
    const response = await this.upstream.fetch(url, {
      ...fetchInit,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (allowNotFound && response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      const error = new Error(`External metadata provider returned HTTP ${response.status}.`);
      (error as { status?: number }).status = response.status;
      throw error;
    }
    return await readJson(response, MAX_RESPONSE_BYTES);
  }

  private async lookupImdb(
    parsed: Extract<ParsedExternalQuery, { kind: 'text' | 'imdb' }>,
    target: ExternalLookupTarget,
  ): Promise<ExternalLookupRow[]> {
    const normalized = (parsed.kind === 'imdb' ? parsed.id : parsed.query).trim().toLowerCase();
    const firstMatch = normalized.match(/[a-z0-9]/);
    const first = firstMatch ? firstMatch[0]! : '_';
    const slug = encodeURIComponent(normalized.replace(/\s+/g, '_'));
    if (!slug || slug === '.' || slug === '..') return [];

    const data = await this.requestJson(`${this.imdbBase}/suggestion/${first}/${slug}.json`);
    return normalizeImdbSuggestions(data, target);
  }

  private tmdbRequestOptions(pathAndQuery: string): {
    url: string;
    headers: Record<string, string>;
  } {
    const url = new URL(`${this.tmdbBase}/3${pathAndQuery}`);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.tmdbApiKey!.includes('.')) {
      headers.Authorization = `Bearer ${this.tmdbApiKey}`;
    } else {
      url.searchParams.set('api_key', this.tmdbApiKey!);
    }
    return { url: url.href, headers };
  }

  private async fetchTmdbJson(pathAndQuery: string, allowNotFound = false): Promise<any | null> {
    const { url, headers } = this.tmdbRequestOptions(pathAndQuery);
    return this.requestJson(url, { headers, allowNotFound });
  }

  private async lookupTmdb(
    parsed: ParsedExternalQuery,
    target: ExternalLookupTarget,
  ): Promise<ExternalLookupRow[]> {
    if (parsed.kind === 'text') {
      const queries: Promise<ExternalLookupRow[]>[] = [];
      if (target === 'sonarr' || target === 'all') {
        queries.push(
          this.fetchTmdbJson(
            `/search/tv?query=${encodeURIComponent(parsed.query)}&include_adult=false`,
          ).then((data) =>
            (Array.isArray(data?.results) ? data.results : [])
              .slice(0, MAX_LOOKUP_ROWS)
              .map((row: unknown) => normalizeTmdbRow(row, 'sonarr'))
              .filter((row: ExternalLookupRow | undefined): row is ExternalLookupRow =>
                Boolean(row),
              ),
          ),
        );
      }
      if (target === 'radarr' || target === 'all') {
        queries.push(
          this.fetchTmdbJson(
            `/search/movie?query=${encodeURIComponent(parsed.query)}&include_adult=false`,
          ).then((data) =>
            (Array.isArray(data?.results) ? data.results : [])
              .slice(0, MAX_LOOKUP_ROWS)
              .map((row: unknown) => normalizeTmdbRow(row, 'radarr'))
              .filter((row: ExternalLookupRow | undefined): row is ExternalLookupRow =>
                Boolean(row),
              ),
          ),
        );
      }
      const batches = await Promise.all(queries);
      return batches.flat().slice(0, MAX_LOOKUP_ROWS);
    }

    if (parsed.kind === 'imdb' || parsed.kind === 'tvdb') {
      const source = parsed.kind === 'imdb' ? 'imdb_id' : 'tvdb_id';
      const data = await this.fetchTmdbJson(
        `/find/${encodeURIComponent(String(parsed.id))}?external_source=${source}`,
      );
      const rows: ExternalLookupRow[] = [];
      if ((target === 'sonarr' || target === 'all') && Array.isArray(data?.tv_results)) {
        for (const row of data.tv_results.slice(0, MAX_LOOKUP_ROWS)) {
          const normalized = normalizeTmdbRow(row, 'sonarr', {
            ...(parsed.kind === 'tvdb' ? { tvdbId: parsed.id } : { imdb: parsed.id }),
          });
          if (normalized) rows.push(normalized);
        }
      }
      if ((target === 'radarr' || target === 'all') && Array.isArray(data?.movie_results)) {
        for (const row of data.movie_results.slice(0, MAX_LOOKUP_ROWS)) {
          const normalized = normalizeTmdbRow(
            row,
            'radarr',
            parsed.kind === 'imdb' ? { imdb: parsed.id } : undefined,
          );
          if (normalized) rows.push(normalized);
        }
      }
      return rows;
    }

    const directCalls: Promise<ExternalLookupRow | undefined>[] = [];
    if (target === 'radarr' || target === 'all') {
      directCalls.push(
        this.fetchTmdbJson(`/movie/${parsed.id}?append_to_response=external_ids`, true).then(
          (data) => (data ? normalizeTmdbRow(data, 'radarr') : undefined),
        ),
      );
    }
    if (target === 'sonarr' || target === 'all') {
      directCalls.push(
        this.fetchTmdbJson(`/tv/${parsed.id}?append_to_response=external_ids`, true).then((data) =>
          data ? normalizeTmdbRow(data, 'sonarr') : undefined,
        ),
      );
    }
    const items = await Promise.all(directCalls);
    return items.filter((item): item is ExternalLookupRow => Boolean(item));
  }

  private async getTvdbToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.tvdbToken && Date.now() < this.tvdbToken.expiresAt) {
      return this.tvdbToken.token;
    }
    if (!forceRefresh && this.tvdbLoginFlight) {
      return this.tvdbLoginFlight;
    }

    const flight = (async () => {
      const data = (await this.requestJson(`${this.tvdbBase}/v4/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ apikey: this.tvdbApiKey }),
      })) as { data?: { token?: unknown } } | null;

      const token = data?.data?.token;
      if (typeof token !== 'string' || !token) {
        throw new Error('TVDB login did not return a token.');
      }
      this.tvdbToken = { token, expiresAt: Date.now() + TVDB_TOKEN_TTL_MS };
      return token;
    })().finally(() => {
      if (this.tvdbLoginFlight === flight) this.tvdbLoginFlight = undefined;
    });

    this.tvdbLoginFlight = flight;
    return flight;
  }

  private async fetchTvdbJson(pathAndQuery: string, allowNotFound = false): Promise<any | null> {
    const sendWithToken = async (token: string) =>
      this.requestJson(`${this.tvdbBase}/v4${pathAndQuery}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        allowNotFound,
      });

    try {
      return await sendWithToken(await this.getTvdbToken());
    } catch (error) {
      if ((error as { status?: number })?.status === 401) {
        this.tvdbToken = null;
        return sendWithToken(await this.getTvdbToken(true));
      }
      throw error;
    }
  }

  private async lookupTvdb(
    parsed: ParsedExternalQuery,
    target: ExternalLookupTarget,
  ): Promise<ExternalLookupRow[]> {
    if (parsed.kind === 'text') {
      const typeParam =
        target === 'sonarr' ? '&type=series' : target === 'radarr' ? '&type=movie' : '';
      const data = await this.fetchTvdbJson(
        `/search?query=${encodeURIComponent(parsed.query)}${typeParam}`,
      );
      const rows = Array.isArray(data?.data) ? data.data : [];
      return rows
        .slice(0, MAX_LOOKUP_ROWS)
        .map((row: unknown) => normalizeTvdbRow(row))
        .filter((row: ExternalLookupRow | undefined): row is ExternalLookupRow => {
          if (!row) return false;
          return target === 'all' || row.kind === target;
        });
    }

    if (parsed.kind === 'imdb') {
      const remote = await this.fetchTvdbJson(
        `/search/remoteid/${encodeURIComponent(parsed.id)}`,
        true,
      );
      const entries = Array.isArray(remote?.data) ? remote.data : [];
      const mapped: ExternalLookupRow[] = [];
      for (const entry of entries.slice(0, MAX_LOOKUP_ROWS)) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.series && (target === 'sonarr' || target === 'all')) {
          const row = normalizeTvdbRow(entry.series, 'sonarr');
          if (row) mapped.push({ ...row, imdb: row.imdb ?? parsed.id });
        }
        if (entry.movie && (target === 'radarr' || target === 'all')) {
          const row = normalizeTvdbRow(entry.movie, 'radarr');
          if (row) mapped.push({ ...row, imdb: row.imdb ?? parsed.id });
        }
        if (!entry.series && !entry.movie) {
          const row = normalizeTvdbRow(entry);
          if (row && (target === 'all' || row.kind === target)) {
            mapped.push({ ...row, imdb: row.imdb ?? parsed.id });
          }
        }
      }
      if (mapped.length > 0) return mapped;

      const searchFallback = await this.fetchTvdbJson(
        `/search?query=${encodeURIComponent(parsed.id)}`,
      );
      const rows = Array.isArray(searchFallback?.data) ? searchFallback.data : [];
      return rows
        .slice(0, MAX_LOOKUP_ROWS)
        .map((row: unknown) => normalizeTvdbRow(row))
        .filter((row: ExternalLookupRow | undefined): row is ExternalLookupRow => {
          if (!row) return false;
          return target === 'all' || row.kind === target;
        });
    }

    if (parsed.kind === 'tvdb') {
      const directCalls: Promise<ExternalLookupRow | undefined>[] = [];
      if (target === 'sonarr' || target === 'all') {
        directCalls.push(
          this.fetchTvdbJson(`/series/${parsed.id}/extended`, true).then((data) =>
            data?.data ? normalizeTvdbRow(data.data, 'sonarr') : undefined,
          ),
        );
      }
      if (target === 'radarr' || target === 'all') {
        directCalls.push(
          this.fetchTvdbJson(`/movies/${parsed.id}/extended`, true).then((data) =>
            data?.data ? normalizeTvdbRow(data.data, 'radarr') : undefined,
          ),
        );
      }
      const items = await Promise.all(directCalls);
      return items.filter((item): item is ExternalLookupRow => Boolean(item));
    }

    return [];
  }
}
