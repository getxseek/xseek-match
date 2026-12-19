import { ExpiringCache, InFlight } from '../lib/caching.js';
import { rankTitles } from '../lib/media-titles.js';
import type { ConnectionRecord as Connection } from '../storage/integrations-store.js';
import { lookupArr, type ArrLookupResult } from './arr-lookup.js';
import { parseExternalQuery, type ExternalLookupService } from './external-lookup.js';
import { connectionCacheKey, type SonarrAliases } from './sonarr-aliases.js';

export type LookupTarget = 'sonarr' | 'radarr' | 'all';

type AliasedResult = ArrLookupResult & { aliases: string[] };
type MergedResult = AliasedResult & { sources: string[] };

export interface TitleLookupOptions {
  allowExternal?: boolean;
}

const MAX_CONCURRENT_LOOKUPS = 2;
const FOUND_TTL_MS = 86_400_000;
const NOT_FOUND_TTL_MS = 300_000;

export function parseLookupRequest(input: Record<string, unknown>): {
  title: string;
  target: LookupTarget;
} {
  const { title, contentType } = input;
  if (
    typeof title !== 'string' ||
    title.trim().length < 2 ||
    title.length > 200 ||
    !['tv', 'movie', 'all'].includes(String(contentType))
  ) {
    throw new Error('Enter at least two characters and choose TV or Movie.');
  }
  const target = contentType === 'tv' ? 'sonarr' : contentType === 'movie' ? 'radarr' : 'all';
  return { title, target };
}

/** Combines rows that several instances returned for the same title into one entry. */
function mergeByKey(resultsPerInstance: AliasedResult[][]): MergedResult[] {
  const merged = new Map<string, MergedResult>();
  for (const row of resultsPerInstance.flat()) {
    const existing = merged.get(row.key);
    if (!existing) {
      merged.set(row.key, { ...row, sources: [row.source] });
      continue;
    }
    existing.aliases = [...new Set([...existing.aliases, ...row.aliases])];
    if (!existing.originalTitle && row.originalTitle) existing.originalTitle = row.originalTitle;
    if (!existing.imdb && row.imdb) existing.imdb = row.imdb;
    if (!existing.tmdbId && row.tmdbId) existing.tmdbId = row.tmdbId;
    if (!existing.poster && row.poster) existing.poster = row.poster;
    existing.anime ||= row.anime;
    if (!existing.sources.includes(row.source)) existing.sources.push(row.source);
  }
  return [...merged.values()];
}

/** Title search across every enabled Sonarr/Radarr instance, enriched with library aliases and optional external fallback. */
export class TitleLookup {
  private cache = new ExpiringCache<string, object>(100);
  private lookups = new InFlight<string, object>();

  constructor(
    private readonly aliases: SonarrAliases,
    private readonly external?: ExternalLookupService,
  ) {}

  /** Cached results may predate alias enrichment; call when aliases change. */
  invalidate(): void {
    this.cache.clear();
  }

  settled(): Promise<void> {
    return this.lookups.settled();
  }

  lookup(
    title: string,
    target: LookupTarget,
    connections: Connection[],
    options: TitleLookupOptions = {},
  ): Promise<object> {
    const allowExternal = options.allowExternal === true && Boolean(this.external);
    const cacheKey = JSON.stringify([
      title.trim().toLowerCase(),
      target,
      connections.map(connectionCacheKey),
      allowExternal ? this.external!.configKey() : false,
    ]);

    const cached = this.cache.get(cacheKey);
    if (cached) return Promise.resolve({ ...cached, cached: true });

    const active = this.lookups.get(cacheKey);
    if (active) return active;
    if (this.lookups.size >= MAX_CONCURRENT_LOOKUPS) {
      return Promise.reject(new Error('Title lookup is busy. Retry shortly.'));
    }
    return this.lookups.run(cacheKey, () =>
      this.search(title, target, connections, allowExternal, cacheKey),
    );
  }

  private async lookupWithAliases(connection: Connection, title: string) {
    if (connection.kind === 'sonarr') void this.aliases.load(connection);
    const rows = await lookupArr(connection, title);
    const aliases = this.aliases.current(connection);
    return rows.map((row) => ({ ...row, aliases: aliases.get(row.id) || [] }));
  }

  private async search(
    title: string,
    target: LookupTarget,
    connections: Connection[],
    allowExternal: boolean,
    cacheKey: string,
  ) {
    const startTime = performance.now();
    const responses = await Promise.allSettled(
      connections.map((connection) => this.lookupWithAliases(connection, title)),
    );
    const succeeded = responses.flatMap((response) =>
      response.status === 'fulfilled' ? [response.value] : [],
    );
    const arrFailed = responses.length - succeeded.length;
    const enrichmentPending = connections.some(
      (connection) => connection.kind === 'sonarr' && this.aliases.isLoading(connection),
    );

    const shouldRunExternal = allowExternal && (connections.length === 0 || succeeded.length === 0);

    let externalRows: AliasedResult[] = [];
    let externalFailed = false;
    let fallbackProviders: string[] = [];

    if (shouldRunExternal && this.external) {
      try {
        const externalResult = await this.external.lookup(title.trim(), target);
        externalRows = externalResult.results;
        fallbackProviders = externalResult.providers;
        externalFailed = externalResult.failed;
      } catch {
        externalFailed = true;
      }
    }

    const merged = succeeded.length > 0 ? mergeByKey(succeeded) : mergeByKey([externalRows]);
    const trimmedTitle = title.trim();
    const ranked = rankTitles(merged, trimmedTitle);
    const directQuery = shouldRunExternal ? parseExternalQuery(trimmedTitle) : undefined;
    const matches =
      directQuery && directQuery.kind !== 'text'
        ? ranked.map((row) => ({ ...row, directMatch: true }))
        : ranked;

    const failed = connections.length > 0 ? arrFailed : externalFailed ? 1 : 0;
    const fallback = shouldRunExternal && succeeded.length === 0 && matches.length > 0;

    const value = {
      ok: true,
      enrichmentPending,
      matches,
      elapsedMs: Math.round(performance.now() - startTime),
      instances: connections.length,
      failed,
      ...(fallback ? { fallback: true, fallbackProviders } : {}),
    };

    if (failed === 0 && !externalFailed && !enrichmentPending) {
      this.cache.set(cacheKey, value, matches.length ? FOUND_TTL_MS : NOT_FOUND_TTL_MS);
    }
    return value;
  }
}
