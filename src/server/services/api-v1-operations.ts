import { API_LIMITS, type ApiScope, type PublicApiKey } from '../../contracts/api-v1.js';
import type { GrabTargetPreference } from '../../contracts/preferences.js';
import type { Result } from '../../contracts/search.js';
import {
  defaultMatching,
  groupResults,
  isFreeleech,
  validMatching,
  type MatchingConfig,
} from '../../domain/matching/group.js';
import { parseReleaseName } from '../../parser/parse-release-name.js';
import type { TrackerAccount } from '../../tracker-accounts.js';
import type { IPreferencesStore } from '../storage/preferences-store.js';
import type { IStatisticsStore } from '../storage/statistics-store.js';
import type { ApiKeys } from './api-key-service.js';
import type { GrabService, GrabTargetInfo } from './grab-service.js';
import type { Integrations } from './integrations-service.js';
import { ProwlarrGrabError, type ProwlarrService } from './prowlarr-service.js';
import { QuiGrabError, validateHashes, type QuiPresence } from './qui-service.js';
import {
  SearchFailure,
  type SearchService,
  type SearchSnapshot,
  type TvSearchNumbering,
} from './search-service.js';
import { UpstreamPaused } from './upstream-policy.js';

const IMDB_ID = /^tt\d{1,12}$/;
const TV_NUMBERING_SUFFIX = /\s+S(\d{1,3})(?:E(\d{1,3}))?$/i;
const PUBLIC_DETAILS_PATH = /^\/(?:details\.php|torrents\/details\/\d+)$/i;

function invalid(message = 'Invalid request.'): never {
  throw new SearchFailure(400, 'invalid_request', message);
}
function requireInteger(value: unknown, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) invalid();
  return Number(value);
}
function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function validateFields(input: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(input).some((key) => !allowed.includes(key))) invalid('Unknown request field.');
}
export function parseApiSearch(
  input: Record<string, unknown>,
  limits: { default: number; max: number } = {
    default: API_LIMITS.defaultSearchResults,
    max: API_LIMITS.searchResults,
  },
): {
  params: URLSearchParams;
  limit: number;
  indexerIds?: number[];
  tvNumbering?: TvSearchNumbering;
} {
  validateFields(input, ['query', 'selection', 'numbering', 'indexerIds', 'limit', 'refresh']);
  if (input.refresh !== undefined && typeof input.refresh !== 'boolean')
    invalid('refresh must be true or false.');
  if (
    typeof input.query !== 'string' ||
    input.query.trim().length < API_LIMITS.queryMinCharacters ||
    input.query.length > API_LIMITS.queryMaxCharacters
  )
    invalid('Query must contain 2–200 characters.');
  const query = input.query.trim();
  let tvNumbering: TvSearchNumbering | undefined;
  const params = new URLSearchParams();
  if (input.selection !== undefined) {
    const selection = requireObject(input.selection);
    validateFields(selection, ['mediaType', 'ids', 'season', 'episode']);
    const ids = requireObject(selection.ids);
    if (selection.mediaType !== 'tv' && selection.mediaType !== 'movie') invalid();
    validateFields(ids, selection.mediaType === 'tv' ? ['tvdb', 'imdb'] : ['tmdb', 'imdb']);
    const id = requireInteger(selection.mediaType === 'tv' ? ids.tvdb : ids.tmdb, 1, 2_147_483_647);
    params.set('kind', selection.mediaType === 'tv' ? 'sonarr' : 'radarr');
    params.set('id', String(id));
    if (ids.imdb !== undefined) {
      if (typeof ids.imdb !== 'string' || !IMDB_ID.test(ids.imdb)) invalid();
      params.set('imdb', ids.imdb);
    }
    if (
      selection.mediaType === 'movie' &&
      (selection.season !== undefined || selection.episode !== undefined)
    )
      invalid('Movies do not accept season or episode.');
    if (selection.episode !== undefined && selection.season === undefined)
      invalid('Episode requires a season.');
    if (selection.season !== undefined) {
      const season = requireInteger(selection.season, 0, 999);
      const episode =
        selection.episode === undefined ? undefined : requireInteger(selection.episode, 0, 999);
      const suffix = query.match(TV_NUMBERING_SUFFIX);
      if (
        suffix &&
        (Number(suffix[1]) !== season ||
          (episode !== undefined && Number(suffix[2]) !== episode) ||
          (episode === undefined && suffix[2] !== undefined))
      )
        invalid('Query numbering conflicts with selection.');
      if (!suffix) tvNumbering = { season, episode };
    }
  }
  if (input.numbering !== undefined && input.numbering !== 'tvdb' && input.numbering !== 'release')
    invalid();
  if (input.numbering === 'release' && params.get('kind') !== 'sonarr')
    invalid('Release numbering requires a TV selection.');
  params.set('q', query);
  if (input.refresh) params.set('refresh', '1');
  params.set('numbering', String(input.numbering ?? 'tvdb'));
  let indexerIds: number[] | undefined;
  if (input.indexerIds !== undefined) {
    if (
      !Array.isArray(input.indexerIds) ||
      !input.indexerIds.length ||
      input.indexerIds.length > API_LIMITS.selectedIndexers
    )
      invalid('Choose 1–100 indexers.');
    indexerIds = [...new Set(input.indexerIds.map((id) => requireInteger(id, 1, 2_147_483_647)))];
  }
  return {
    params,
    tvNumbering,
    limit: input.limit === undefined ? limits.default : requireInteger(input.limit, 1, limits.max),
    indexerIds,
  };
}

export interface ApiOperationsOptions {
  keys: ApiKeys;
  search: SearchService;
  grabs: GrabService;
  integrations: Integrations;
  prowlarr: ProwlarrService;
  statistics: Pick<IStatisticsStore, 'snapshot'>;
  preferences: Pick<IPreferencesStore, 'snapshot'>;
  configured: boolean;
}

export interface ApiReply {
  data: unknown;
  meta?: Record<string, unknown>;
}

export interface ApiCall {
  key: PublicApiKey;
  input: Record<string, unknown>;
  signal: AbortSignal;
}

export type ApiOperationName =
  | 'capabilities'
  | 'me'
  | 'indexers'
  | 'titles.lookup'
  | 'search'
  | 'search.groups'
  | 'accounts'
  | 'torrents.presence'
  | 'statistics.overlap'
  | 'cross-seeds.search'
  | 'cross-seeds'
  | 'grabs.targets'
  | 'grabs';

interface ApiOperation {
  /** Every scope the key needs. */
  scopes?: ApiScope[];
  run(call: ApiCall): Promise<ApiReply> | ApiReply;
}

type Warning = { code: string; message: string };

/** Release names parsed per event-loop turn (~10 ms), so a large search never stalls requests. */
const PARSE_BATCH = 100;

/** Releases compared with qui per event-loop turn. */
const CROSS_SEED_BATCH = 100;
/** The same bound the browser uses. */
const MAX_CROSS_SEED_RELEASES = 500;
const RELEASE_ID = /^[a-f0-9]{64}$/;
const QUI_TARGET = /^qui:([^:]{1,128}):([1-9]\d{0,8})$/;

function targetId(target: GrabTargetPreference): string {
  return target.kind === 'prowlarr'
    ? 'prowlarr'
    : `qui:${target.connectionId}:${target.instanceId}`;
}
function parseTarget(value: unknown): GrabTargetPreference {
  if (value === 'prowlarr') return { kind: 'prowlarr' };
  const qui = typeof value === 'string' ? QUI_TARGET.exec(value) : null;
  if (!qui) invalid('target must be an ID from the list of grab targets.');
  return { kind: 'qui', connectionId: qui[1]!, instanceId: Number(qui[2]) };
}
function toApiTarget(target: GrabTargetInfo) {
  return {
    id: targetId(
      target.kind === 'prowlarr'
        ? { kind: 'prowlarr' }
        : { kind: 'qui', connectionId: target.connectionId!, instanceId: target.instanceId! },
    ),
    kind: target.kind,
    connection: target.connectionName,
    client: target.instanceName,
  };
}

const GRAB_FAILURE_CODES: Readonly<Record<number, string>> = {
  400: 'invalid_request',
  409: 'cross_seed_rejected',
  429: 'upstream_paused',
  503: 'dependency_unavailable',
  504: 'upstream_timeout',
};
function grabFailure(error: unknown, crossSeed: boolean): unknown {
  if (!(error instanceof ProwlarrGrabError || error instanceof QuiGrabError)) return error;
  if (!error.uncertain)
    return new SearchFailure(
      error.status,
      GRAB_FAILURE_CODES[error.status] ?? 'upstream_failed',
      error.message,
    );
  // qui recognises a torrent it already cross-seeded, so only an ordinary grab can go in twice.
  const advice = crossSeed ? '' : ' It may have been sent: check the client before retrying.';
  return new SearchFailure(error.status, 'grab_uncertain', `${error.message}${advice}`);
}

/** The failure a caller may see. Anything unexpected becomes a generic upstream error. */
export function toApiFailure(error: unknown): SearchFailure {
  if (error instanceof SearchFailure) return error;
  if (error instanceof UpstreamPaused)
    return new SearchFailure(
      429,
      'upstream_paused',
      'Upstream requested a pause.',
      Math.max(1, Math.ceil((error.until - Date.now()) / 1000)),
    );
  if (error instanceof Error && error.message.includes('lookup is busy'))
    return new SearchFailure(429, 'lookup_busy', 'Title lookup is busy.', 1);
  return new SearchFailure(502, 'upstream_failed', 'Could not complete the upstream operation.');
}

function toApiRelease(result: Result) {
  const infoUrl =
    result.infoUrl && PUBLIC_DETAILS_PATH.test(new URL(result.infoUrl).pathname)
      ? result.infoUrl
      : undefined;
  return {
    id: result.guid,
    title: result.title,
    indexerId: result.indexerId,
    indexer: result.indexer,
    size: result.size > 0 ? result.size : undefined,
    seeders: result.seeders,
    infoHash: result.infoHash,
    infoUrl,
    categories: result.categories,
    indexerFlags: result.indexerFlags,
  };
}

function searchMeta(snapshot: SearchSnapshot, params: URLSearchParams, truncated: boolean) {
  return {
    retrievedAt: snapshot.retrievedAt,
    cached: snapshot.cached,
    cacheAgeMs: snapshot.cacheAgeMs,
    effectiveQuery: snapshot.effectiveQuery,
    searchMode: snapshot.searchMode,
    numbering: params.get('numbering'),
    textFallback: snapshot.textFallback,
    completeness: 'unknown',
    truncated,
    warnings: [
      { code: 'initial_response', message: snapshot.note },
      ...(snapshot.cacheWarning
        ? [{ code: 'cache_write_failed', message: snapshot.cacheWarning }]
        : []),
    ],
  };
}

function toApiAccount(account: TrackerAccount) {
  return {
    indexerId: account.indexerId,
    name: account.name,
    status: account.status,
    group: account.group,
    ratio: account.ratio,
    uploadedGib: account.uploadedGib,
    downloadedGib: account.downloadedGib,
    bufferGib: account.bufferGib,
    seeding: account.seeding,
    seedSizeGib: account.seedSizeGib,
    bonusPoints: account.bonusPoints,
    uploadGibPerDay: account.uploadGibPerDay,
    warnings: account.warnings,
    target: account.target,
    updatedAt: account.updatedAt ? account.updatedAt * 1000 : null,
  };
}

interface PresenceQuery {
  hashes: string[];
  releases: Array<{ key: string; title: string; size: number; sourceUrl?: string }>;
  title: string;
}

function parsePresence(input: Record<string, unknown>): PresenceQuery {
  validateFields(input, ['hashes', 'releases', 'title']);
  if (input.hashes === undefined && input.releases === undefined)
    invalid('Provide hashes or releases.');

  let hashes: string[] = [];
  if (input.hashes !== undefined) {
    try {
      hashes = validateHashes(input.hashes);
    } catch {
      invalid(`Provide 1–${API_LIMITS.presenceHashes} valid infohashes.`);
    }
  }

  let releases: PresenceQuery['releases'] = [];
  if (input.releases !== undefined) {
    if (
      !Array.isArray(input.releases) ||
      !input.releases.length ||
      input.releases.length > API_LIMITS.presenceReleases
    )
      invalid(`Provide 1–${API_LIMITS.presenceReleases} releases.`);
    releases = input.releases.map((value: unknown, index) => {
      const release = requireObject(value);
      validateFields(release, ['title', 'size', 'infoUrl']);
      const { title, infoUrl } = release;
      if (typeof title !== 'string' || !title.trim() || title.length > 1000)
        invalid('Each release needs a title of up to 1000 characters.');
      if (infoUrl !== undefined && (typeof infoUrl !== 'string' || infoUrl.length > 4096))
        invalid('infoUrl must be a string.');
      return {
        key: String(index),
        title,
        size: requireInteger(release.size ?? 0, 0, Number.MAX_SAFE_INTEGER),
        sourceUrl: infoUrl as string | undefined,
      };
    });
  }

  const title = input.title ?? '';
  if (typeof title !== 'string' || title.length > API_LIMITS.queryMaxCharacters)
    invalid('title must be up to 200 characters.');
  // Clients are searched by this title, so a release name alone is not enough to find a match.
  if (releases.length && !title.trim()) invalid('releases need the title they share.');
  return { hashes, releases, title };
}

/** API v1 operations, shared by the REST routes and the MCP endpoint. */
export class ApiOperations {
  constructor(private options: ApiOperationsOptions) {}

  private readonly operations: Record<ApiOperationName, ApiOperation> = {
    capabilities: { run: () => this.capabilities() },
    me: { run: ({ key }) => ({ data: key }) },
    indexers: { scopes: ['indexers:read'], run: () => this.indexers() },
    'titles.lookup': { scopes: ['titles:read'], run: ({ input }) => this.lookupTitles(input) },
    search: { scopes: ['search:read'], run: (call) => this.search(call) },
    'search.groups': { scopes: ['search:read'], run: (call) => this.searchGroups(call) },
    accounts: { scopes: ['accounts:read'], run: () => this.accounts() },
    'torrents.presence': { scopes: ['torrents:read'], run: ({ input }) => this.presence(input) },
    'statistics.overlap': { scopes: ['statistics:read'], run: ({ input }) => this.overlap(input) },
    'cross-seeds.search': {
      scopes: ['search:read', 'torrents:read'],
      run: (call) => this.searchCrossSeeds(call),
    },
    'cross-seeds': { scopes: ['grab:write'], run: (call) => this.crossSeed(call) },
    'grabs.targets': { scopes: ['grab:write'], run: () => this.grabTargets() },
    grabs: { scopes: ['grab:write'], run: (call) => this.grab(call) },
  };

  allows(key: PublicApiKey, name: ApiOperationName): boolean {
    return (this.operations[name].scopes ?? []).every((scope) => key.scopes.includes(scope));
  }

  requireScope(key: PublicApiKey, name: ApiOperationName): void {
    if (!this.allows(key, name))
      throw new SearchFailure(
        403,
        'insufficient_scope',
        `Requires ${this.operations[name].scopes!.join(' and ')}.`,
      );
  }

  async run(name: ApiOperationName, call: ApiCall): Promise<ApiReply> {
    this.requireScope(call.key, name);
    return this.operations[name].run(call);
  }

  private hasConnection(kind: string): boolean {
    return this.options.integrations
      .list()
      .some((connection) => connection.enabled && connection.kind === kind);
  }

  private requireProwlarr(): void {
    if (!this.options.configured)
      throw new SearchFailure(503, 'dependency_unavailable', 'Prowlarr is not connected.');
  }

  private capabilities(): ApiReply {
    return {
      data: {
        version: '1',
        operations: Object.keys(this.operations),
        searchAvailable: this.options.configured,
        titleLookup: {
          tv: this.hasConnection('sonarr'),
          movie: this.hasConnection('radarr'),
        },
        accountsAvailable: this.hasConnection('yata'),
        presenceAvailable: this.hasConnection('qui'),
        grabAvailable: this.options.configured && this.options.grabs.enabled(),
        limits: {
          ...API_LIMITS,
          liveSearchConcurrency: 1,
          deadlineSeconds: 90,
        },
      },
    };
  }

  private async indexers(): Promise<ApiReply> {
    this.requireProwlarr();
    const indexers = (await this.options.prowlarr.getIndexers()).map(
      ({ id, name, categories, available }) => ({ id, name, categories, available }),
    );
    return { data: { indexers } };
  }

  private async lookupTitles(input: Record<string, unknown>): Promise<ApiReply> {
    validateFields(input, ['query', 'mediaType', 'limit']);
    if (
      typeof input.query !== 'string' ||
      input.query.trim().length < API_LIMITS.queryMinCharacters ||
      input.query.length > API_LIMITS.queryMaxCharacters ||
      !['tv', 'movie', 'all'].includes(String(input.mediaType))
    )
      invalid('Query must contain 2–200 characters and mediaType must be tv, movie or all.');
    const limit =
      input.limit === undefined
        ? API_LIMITS.defaultLookupResults
        : requireInteger(input.limit, 1, API_LIMITS.lookupResults);
    const result = (await this.options.integrations.execute({
      action: 'lookup',
      title: input.query,
      contentType: input.mediaType,
      externalFallback: false,
    })) as {
      matches: Array<{
        kind: string;
        id: number;
        title: string;
        year: number | null;
        aliases: string[];
        imdb?: string;
        poster?: string;
        originalTitle?: string;
      }>;
      failed: number;
      instances: number;
      enrichmentPending: boolean;
      cached?: boolean;
    };
    if (!result.instances)
      throw new SearchFailure(
        503,
        'dependency_unavailable',
        'No title lookup source is configured for this media type.',
      );
    if (result.failed === result.instances)
      throw new SearchFailure(502, 'upstream_failed', 'All title lookup sources failed.');
    const matches = result.matches.slice(0, limit).map((row) => ({
      mediaType: row.kind === 'sonarr' ? 'tv' : 'movie',
      ids: {
        [row.kind === 'sonarr' ? 'tvdb' : 'tmdb']: row.id,
        ...(row.imdb ? { imdb: row.imdb } : {}),
      },
      title: row.title,
      year: row.year,
      aliases: row.aliases,
      originalTitle: row.originalTitle,
      artwork: row.poster,
    }));
    return {
      data: { matches },
      meta: {
        cached: result.cached === true,
        enrichmentPending: result.enrichmentPending,
        truncated: result.matches.length > limit,
        warnings: result.failed
          ? [{ code: 'lookup_partial', message: 'Some title lookup sources failed.' }]
          : [],
      },
    };
  }

  /** Runs one search. Callers check `signal` afterwards: nobody is left to answer once it aborts. */
  private async snapshot(
    { key, signal }: ApiCall,
    parsed: ReturnType<typeof parseApiSearch>,
  ): Promise<SearchSnapshot> {
    const { keys, prowlarr, search } = this.options;
    this.requireProwlarr();
    signal.throwIfAborted();
    if (parsed.indexerIds) {
      const indexers = await prowlarr.getIndexers();
      signal.throwIfAborted();
      if (
        parsed.indexerIds.some(
          (id) => !indexers.some((indexer) => indexer.id === id && indexer.available),
        )
      )
        invalid('Unknown or unavailable indexer ID.');
      parsed.params.set(
        'exclude',
        indexers
          .filter((indexer) => !parsed.indexerIds!.includes(indexer.id))
          .map((indexer) => indexer.id)
          .join(','),
      );
    }
    return search.search(
      parsed.params,
      signal,
      () => {
        const retry = keys.consumeRequestBudget(key.id, 'live-search');
        if (retry)
          throw new SearchFailure(
            429,
            'rate_limited',
            'Live search attempt budget exceeded.',
            retry,
          );
      },
      parsed.indexerIds ? new Set(parsed.indexerIds) : undefined,
      parsed.tvNumbering,
    );
  }

  private async search(call: ApiCall): Promise<ApiReply> {
    const parsed = parseApiSearch(call.input);
    const snapshot = await this.snapshot(call, parsed);
    const results = [...snapshot.results]
      .sort(
        (left, right) => left.indexerId - right.indexerId || left.guid.localeCompare(right.guid),
      )
      .slice(0, parsed.limit)
      .map(toApiRelease);
    return {
      data: { results },
      meta: searchMeta(snapshot, parsed.params, snapshot.results.length > parsed.limit),
    };
  }

  private async searchGroups(call: ApiCall): Promise<ApiReply> {
    const parsed = parseApiSearch(call.input, {
      default: API_LIMITS.defaultSearchGroups,
      max: API_LIMITS.searchGroups,
    });
    const snapshot = await this.snapshot(call, parsed);

    const names = new Map<Result, ReturnType<typeof parseReleaseName>>();
    for (const [index, result] of snapshot.results.entries()) {
      if (index && index % PARSE_BATCH === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        call.signal.throwIfAborted();
      }
      names.set(result, parseReleaseName(result.title));
    }
    const groups = groupResults(snapshot.results, this.matching(), names);
    return {
      data: {
        groups: groups.slice(0, parsed.limit).map(({ rows, evidence }) => ({
          title: rows[0]!.title,
          evidence,
          indexerCount: new Set(rows.map((row) => row.indexerId)).size,
          releases: rows.map((row) => ({ ...toApiRelease(row), freeleech: isFreeleech(row) })),
        })),
      },
      meta: {
        ...searchMeta(snapshot, parsed.params, groups.length > parsed.limit),
        totalGroups: groups.length,
        totalReleases: snapshot.results.length,
      },
    };
  }

  /** The owner's Matching settings, so groups agree with the app. */
  private matching(): MatchingConfig {
    const saved = this.options.preferences.snapshot().values['xseek-match-matching'];
    try {
      const config = JSON.parse(saved || 'null') as MatchingConfig | null;
      return config && validMatching(config) ? config : defaultMatching;
    } catch {
      return defaultMatching;
    }
  }

  private async accounts(): Promise<ApiReply> {
    if (!this.hasConnection('yata'))
      throw new SearchFailure(503, 'dependency_unavailable', 'Yata is not connected.');
    const result = (await this.options.integrations.execute({ action: 'accounts' })) as {
      accounts: TrackerAccount[];
      unmatched: Array<{ name: string }>;
      failed: string[];
    };
    if (result.failed.length && !result.accounts.length && !result.unmatched.length)
      throw new SearchFailure(502, 'upstream_failed', 'Could not read accounts from Yata.');
    const warnings: Warning[] = [];
    if (result.failed.length)
      warnings.push({ code: 'accounts_partial', message: 'Some Yata connections failed.' });
    if (result.unmatched.length)
      warnings.push({
        code: 'accounts_unmatched',
        message: `${result.unmatched.length} Yata trackers have no matching Prowlarr indexer.`,
      });
    return { data: { accounts: result.accounts.map(toApiAccount) }, meta: { warnings } };
  }

  private async presence(input: Record<string, unknown>): Promise<ApiReply> {
    const { hashes, releases, title } = parsePresence(input);
    if (!this.hasConnection('qui'))
      throw new SearchFailure(503, 'dependency_unavailable', 'qui is not connected.');
    const { integrations } = this.options;
    type Found = { matches: QuiPresence[]; failed: number; truncated?: boolean };
    const [byHash, byRelease] = (await Promise.all([
      hashes.length ? integrations.execute({ action: 'presence', hashes }) : undefined,
      releases.length
        ? integrations.execute({ action: 'release-presence', releases, title })
        : undefined,
    ])) as [Found | undefined, Found | undefined];

    const matches = [
      ...(byHash?.matches ?? []).map(({ hash, client, state }) => ({
        evidence: 'hash',
        hash,
        client,
        state,
      })),
      ...(byRelease?.matches ?? []).map(({ hash, client, state, evidence, resultKey }) => ({
        evidence,
        release: Number(resultKey),
        hash,
        client,
        state,
      })),
    ];
    const warnings: Warning[] = [];
    if (byHash?.failed || byRelease?.failed)
      warnings.push({
        code: 'presence_partial',
        message: 'Some clients could not be checked, so a missing match is not proof of absence.',
      });
    if (byRelease?.truncated)
      warnings.push({
        code: 'presence_truncated',
        message: 'Too many torrents share this title to check them all.',
      });
    return { data: { matches }, meta: { warnings } };
  }

  private overlap(input: Record<string, unknown>): ApiReply {
    validateFields(input, ['limit']);
    const limit =
      input.limit === undefined
        ? API_LIMITS.defaultOverlapPairs
        : requireInteger(input.limit, 1, API_LIMITS.overlapPairs);
    const names = JSON.parse(
      this.options.preferences.snapshot().values['xseek-match-customnames'] || '{}',
    );
    const { overlap } = this.options.statistics.snapshot(names);
    return {
      data: {
        pairs: overlap.slice(0, limit).map((pair) => ({
          indexers: [
            { id: pair.aId, name: pair.a },
            { id: pair.bId, name: pair.b },
          ],
          shared: pair.total,
          evidence: pair.evidence,
        })),
      },
      meta: { truncated: overlap.length > limit },
    };
  }

  /** Search results the owner could cross-seed: in a client already, but not from that tracker. */
  private async searchCrossSeeds(call: ApiCall): Promise<ApiReply> {
    const parsed = parseApiSearch(call.input, {
      default: API_LIMITS.defaultCrossSeeds,
      max: API_LIMITS.crossSeeds,
    });
    if (!this.hasConnection('qui'))
      throw new SearchFailure(503, 'dependency_unavailable', 'qui is not connected.');
    const snapshot = await this.snapshot(call, parsed);
    const results = snapshot.results.slice(0, MAX_CROSS_SEED_RELEASES);

    const found = new Map<string, QuiPresence[]>();
    let failed = false;
    let incomplete = snapshot.results.length > results.length;
    for (let start = 0; start < results.length; start += CROSS_SEED_BATCH) {
      if (start) await new Promise<void>((resolve) => setImmediate(resolve));
      call.signal.throwIfAborted();
      const batch = results.slice(start, start + CROSS_SEED_BATCH).map((result, index) => ({
        key: String(start + index),
        title: result.title,
        size: result.size,
        sourceUrl: result.infoUrl,
      }));
      const presence = await this.options.integrations.findInQui(batch, parsed.params.get('q')!);
      failed ||= presence.failed > 0;
      incomplete ||= presence.truncated;
      for (const match of presence.matches)
        found.set(match.resultKey!, [...(found.get(match.resultKey!) ?? []), match]);
    }

    let alreadyPresent = 0;
    const crossSeeds = [];
    for (const [index, result] of results.entries()) {
      const matches = found.get(String(index));
      if (!matches) continue;
      const hash = result.infoHash?.toLowerCase();
      if (matches.some((match) => match.evidence === 'entry' || match.hash === hash)) {
        alreadyPresent++;
        continue;
      }
      const clients = new Map<string, { target: string; client: string; state: string }>();
      for (const { connectionId, instanceId, client, state } of matches) {
        // The data has to be complete before another torrent can use it.
        if (state === 'downloading' || state === 'checking') continue;
        const target = targetId({ kind: 'qui', connectionId, instanceId });
        if (!clients.has(target) || state === 'seeding')
          clients.set(target, { target, client, state });
      }
      if (clients.size)
        crossSeeds.push({
          ...toApiRelease(result),
          freeleech: isFreeleech(result),
          clients: [...clients.values()],
        });
    }

    const meta = searchMeta(snapshot, parsed.params, crossSeeds.length > parsed.limit);
    const warnings: Warning[] = [...meta.warnings];
    if (failed)
      warnings.push({
        code: 'presence_partial',
        message: 'Some clients could not be checked, so cross-seeds may be missing.',
      });
    if (incomplete)
      warnings.push({
        code: 'presence_truncated',
        message: 'Too many releases or torrents to compare them all.',
      });
    return {
      data: { crossSeeds: crossSeeds.slice(0, parsed.limit) },
      meta: {
        ...meta,
        warnings,
        totalCrossSeeds: crossSeeds.length,
        alreadyPresent,
        totalReleases: snapshot.results.length,
      },
    };
  }

  private async grabTargets(): Promise<ApiReply> {
    const { grabs } = this.options;
    const { targets, failed } = await grabs.targets();
    return {
      data: {
        enabled: grabs.enabled(),
        defaultTarget: targetId(grabs.defaultTarget()),
        targets: targets.map(toApiTarget),
      },
      meta: {
        warnings: failed.length
          ? [{ code: 'targets_partial', message: 'Some qui connections could not be reached.' }]
          : [],
      },
    };
  }

  private async grab(call: ApiCall): Promise<ApiReply> {
    const target =
      call.input.target === undefined
        ? this.options.grabs.defaultTarget()
        : parseTarget(call.input.target);
    await this.send(call, target, false);
    return { data: { status: 'sent', target: targetId(target) } };
  }

  private async crossSeed(call: ApiCall): Promise<ApiReply> {
    const target = parseTarget(call.input.target);
    if (target.kind !== 'qui') invalid('Cross-seeding needs a qui target.');
    const status = await this.send(call, target, true);
    return { data: { status, target: targetId(target) } };
  }

  private async send(
    { key, input, signal }: ApiCall,
    target: GrabTargetPreference,
    crossSeed: boolean,
  ): Promise<string | undefined> {
    const { grabs, keys, prowlarr } = this.options;
    validateFields(input, ['id', 'indexerId', 'target']);
    const { id } = input;
    if (typeof id !== 'string' || !RELEASE_ID.test(id)) invalid('id must be a release ID.');
    const indexerId = requireInteger(input.indexerId, 1, 2_147_483_647);
    this.requireProwlarr();
    if (!grabs.enabled())
      throw new SearchFailure(
        403,
        'grab_disabled',
        'Grab mode is off. The owner can turn it on in Settings.',
      );
    const release = prowlarr.findRelease(id, indexerId);
    if (!release)
      throw new SearchFailure(
        409,
        'release_expired',
        'Search for this release again with refresh set to true, then retry.',
      );
    const retry = keys.consumeRequestBudget(key.id, 'grab');
    if (retry) throw new SearchFailure(429, 'rate_limited', 'Grab budget exceeded.', retry);
    const title = release.title?.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
    try {
      return await grabs.send({ guid: id, indexerId, target, crossSeed, title }, signal);
    } catch (error) {
      throw grabFailure(error, crossSeed);
    }
  }
}
