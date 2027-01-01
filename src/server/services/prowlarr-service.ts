import { isIP } from 'node:net';
import {
  hashResultGuid,
  indexerConfigSignature,
  isFreshIndexerCache,
  parseProwlarrIndexers,
  type Indexer,
  type IndexerCacheRecord,
} from '../lib/prowlarr-results.js';
import { blockedAddress } from '../lib/safe-url.js';
import type { SearchCacheStore } from '../storage/search-cache-store.js';
import {
  UpstreamPaused,
  UpstreamPolicy,
  readBounded,
  readJson,
  retryAfterAt,
} from './upstream-policy.js';
import type { ActivityLog } from './activity-log.js';

export const INDEXER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_GRAB_GUID_ENTRIES = 20_000;
const MAX_TORRENT_BYTES = 10 * 1024 * 1024;
const MAX_TORRENT_REDIRECTS = 3;
const BLOCKED_METADATA_HOSTS = new Set(['metadata.google.internal', 'instance-data.ec2.internal']);

export interface GrabSourceEntry {
  guid: string;
  title?: string;
  downloadUrl?: string;
  magnetUrl?: string;
}

export type GrabTorrentPayload =
  { kind: 'torrent'; data: Uint8Array; filename?: string } | { kind: 'magnet'; magnetUrl: string };

function validateTorrentDownloadUrl(rawUrl: string, baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl, baseUrl);
  } catch {
    throw new ProwlarrGrabError(502, 'Unsafe torrent download URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new ProwlarrGrabError(502, 'Unsafe torrent download URL.');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(hostname) || (isIP(hostname) && blockedAddress(hostname))) {
    throw new ProwlarrGrabError(502, 'Unsafe torrent download URL.');
  }
  return url;
}

/** Connection errors that can happen after Prowlarr already received the request. */
const INTERRUPTED_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

export class ProwlarrGrabError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The release may have been sent even though no usable reply came back. */
    readonly uncertain = false,
  ) {
    super(message);
    this.name = 'ProwlarrGrabError';
  }
}

/** PROWLARR_URL is the legacy name for PROWLARR_BASE_URL. */
export function prowlarrBaseUrl(env: Record<string, string | undefined>): string | undefined {
  return env.PROWLARR_BASE_URL || env.PROWLARR_URL;
}

export interface ProwlarrServiceOptions {
  baseUrl?: string;
  apiKey?: string;
  upstream?: UpstreamPolicy;
  cacheStore: SearchCacheStore;
  logger: ActivityLog;
}

export class ProwlarrService {
  private baseUrl?: string;
  private apiKey?: string;
  private upstream: UpstreamPolicy;
  private cacheStore: SearchCacheStore;
  private logger: ActivityLog;

  private indexerCache: IndexerCacheRecord | null = null;
  private indexerFlight: { forced: boolean; promise: Promise<Indexer[]> } | undefined;
  private generation = 0;
  private grabGuids = new Map<string, GrabSourceEntry>();

  constructor(options: ProwlarrServiceOptions) {
    this.baseUrl = options.baseUrl;
    this.apiKey = options.apiKey;
    this.upstream = options.upstream ?? new UpstreamPolicy();
    this.cacheStore = options.cacheStore;
    this.logger = options.logger;
  }

  get generationNumber(): number {
    return this.generation;
  }

  get cachedAt(): number | null {
    return this.indexerCache?.at ?? null;
  }

  get indexerCount(): number | null {
    return this.indexerCache?.trackers.length ?? null;
  }

  async init(): Promise<void> {
    this.generation = await this.cacheStore.readGeneration();
  }

  async getIndexers(forceRefresh = false): Promise<Indexer[]> {
    const active = this.indexerFlight;
    if (active && (active.forced || !forceRefresh)) return active.promise;

    // A forced refresh can't join a load that may answer from cache, so it runs after it.
    const loaded = active
      ? active.promise.catch(() => {}).then(() => this.loadIndexers(true))
      : this.loadIndexers(forceRefresh);
    const flight = {
      forced: forceRefresh,
      promise: loaded.finally(() => {
        if (this.indexerFlight === flight) this.indexerFlight = undefined;
      }),
    };
    this.indexerFlight = flight;
    return flight.promise;
  }

  private async loadIndexers(forceRefresh = false): Promise<Indexer[]> {
    if (!forceRefresh && !this.indexerCache) {
      this.indexerCache = await this.cacheStore.readIndexers();
    }

    if (!forceRefresh && isFreshIndexerCache(this.indexerCache, INDEXER_CACHE_TTL_MS)) {
      return this.indexerCache.trackers;
    }

    const sanitizedBase = this.baseUrl?.replace(/\/$/, '');
    const response = await this.upstream.fetch(`${sanitizedBase}/api/v1/indexer`, {
      headers: { 'X-Api-Key': this.apiKey! },
      signal: AbortSignal.timeout(15_000),
    });

    if (response.status === 429) {
      throw new UpstreamPaused(retryAfterAt(response.headers.get('retry-after')));
    }
    if (!response.ok) throw new Error('Indexer request failed');

    const rawData = await readJson(response);
    if (!Array.isArray(rawData)) throw new Error('Invalid indexer response');

    const trackers = parseProwlarrIndexers(rawData);
    const hasPreviousTrackers =
      this.indexerCache &&
      Array.isArray(this.indexerCache.trackers) &&
      this.indexerCache.trackers.every((row) => row && Number.isSafeInteger(row.id));

    const configurationChanged =
      hasPreviousTrackers &&
      indexerConfigSignature(this.indexerCache!.trackers) !== indexerConfigSignature(trackers);

    if (forceRefresh || configurationChanged) {
      this.generation = Math.max(this.generation + 1, Date.now());
      try {
        await this.cacheStore.writeGeneration(this.generation);
      } catch {
        this.logger.log('error', 'Could not persist cache generation');
      }
    }

    this.indexerCache = { at: Date.now(), trackers };
    this.logger.log('info', `Synced ${trackers.length} indexers from Prowlarr`);

    try {
      await this.cacheStore.writeIndexers(this.indexerCache);
    } catch {
      this.logger.log('error', 'Could not persist indexer cache');
    }

    return trackers;
  }

  rememberGrabGuids(rawItems: unknown[]): void {
    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      if (
        item.protocol !== 'torrent' ||
        !Number.isSafeInteger(item.indexerId) ||
        Number(item.indexerId) < 1 ||
        typeof item.guid !== 'string' ||
        !item.guid ||
        item.guid.length > 4096
      ) {
        continue;
      }

      let downloadUrl: string | undefined;
      let magnetUrl: string | undefined;
      if (
        typeof item.magnetUrl === 'string' &&
        item.magnetUrl.startsWith('magnet:') &&
        item.magnetUrl.length <= 8192
      ) {
        magnetUrl = item.magnetUrl;
      }
      if (typeof item.downloadUrl === 'string' && item.downloadUrl.length <= 8192) {
        if (item.downloadUrl.startsWith('magnet:')) {
          magnetUrl ??= item.downloadUrl;
        } else if (/^https?:\/\//i.test(item.downloadUrl) || item.downloadUrl.startsWith('/')) {
          downloadUrl = item.downloadUrl;
        }
      }

      const key = `${item.indexerId}:${hashResultGuid(item)}`;
      if (this.grabGuids.has(key)) this.grabGuids.delete(key);
      else if (this.grabGuids.size >= MAX_GRAB_GUID_ENTRIES) {
        this.grabGuids.delete(this.grabGuids.keys().next().value!);
      }
      this.grabGuids.set(key, {
        guid: item.guid,
        title: typeof item.title === 'string' ? item.title.slice(0, 1000) : undefined,
        downloadUrl,
        magnetUrl,
      });
    }
  }

  /** The release behind a result ID, if a search since startup returned it. */
  findRelease(guid: string, indexerId: number): { title?: string } | undefined {
    return this.grabGuids.get(`${indexerId}:${guid}`);
  }

  async fetchTorrentPayload(
    guid: string,
    indexerId: number,
    signal?: AbortSignal,
    filenameHint?: string,
  ): Promise<GrabTorrentPayload> {
    if (
      typeof guid !== 'string' ||
      !guid.trim() ||
      guid.length > 4096 ||
      !Number.isSafeInteger(indexerId) ||
      indexerId < 1
    ) {
      throw new ProwlarrGrabError(400, 'Valid guid and positive integer indexerId are required.');
    }
    if (!this.baseUrl || !this.apiKey) {
      throw new ProwlarrGrabError(503, 'Prowlarr is not connected.');
    }

    const entry = this.grabGuids.get(`${indexerId}:${guid}`);
    if (!entry?.downloadUrl) {
      if (entry?.magnetUrl) return { kind: 'magnet', magnetUrl: entry.magnetUrl };
      if (guid.startsWith('magnet:')) return { kind: 'magnet', magnetUrl: guid };
      throw new ProwlarrGrabError(
        400,
        'No torrent download or magnet URL is available for this release. Refresh the search and try again.',
      );
    }

    const sanitizedBase = this.baseUrl.replace(/\/$/, '');
    const prowlarrOrigin = new URL(sanitizedBase).origin;
    const timeoutSignal = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    let currentUrl = entry.downloadUrl;
    try {
      for (let hop = 0; hop <= MAX_TORRENT_REDIRECTS; hop++) {
        const targetUrl = validateTorrentDownloadUrl(currentUrl, sanitizedBase);
        const headers: Record<string, string> =
          targetUrl.origin === prowlarrOrigin ? { 'X-Api-Key': this.apiKey } : {};
        const response = await this.upstream.fetch(
          targetUrl,
          { headers, signal: requestSignal },
          'manual',
        );

        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          const location = response.headers.get('location');
          if (!location) {
            throw new ProwlarrGrabError(502, 'Torrent download redirect missing location.');
          }
          if (location.startsWith('magnet:')) {
            return { kind: 'magnet', magnetUrl: location };
          }
          if (hop === MAX_TORRENT_REDIRECTS) {
            throw new ProwlarrGrabError(502, 'Too many redirects while downloading torrent.');
          }
          currentUrl = new URL(location, targetUrl).href;
          continue;
        }

        if (response.status === 429) {
          await response.body?.cancel();
          throw new UpstreamPaused(retryAfterAt(response.headers.get('retry-after')));
        }
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel();
          throw new ProwlarrGrabError(502, 'Prowlarr rejected the torrent download request.');
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new ProwlarrGrabError(
            502,
            `Could not download torrent file (HTTP ${response.status}).`,
          );
        }

        const data = await readBounded(response, MAX_TORRENT_BYTES);
        if (!data.byteLength) {
          throw new ProwlarrGrabError(502, 'Downloaded torrent file was empty.');
        }
        return { kind: 'torrent', data, filename: filenameHint };
      }
      throw new ProwlarrGrabError(502, 'Too many redirects while downloading torrent.');
    } catch (error) {
      if (error instanceof UpstreamPaused || error instanceof ProwlarrGrabError) throw error;
      if (timeoutSignal.aborted && !signal?.aborted) {
        throw new ProwlarrGrabError(504, 'Torrent download timed out.');
      }
      if (error instanceof Error && error.message === 'Response too large') {
        throw new ProwlarrGrabError(502, 'Downloaded torrent file exceeds size limit.');
      }
      throw new ProwlarrGrabError(502, 'Could not download torrent file from Prowlarr.');
    }
  }

  async grabRelease(guid: string, indexerId: number, signal?: AbortSignal): Promise<{ ok: true }> {
    if (
      typeof guid !== 'string' ||
      !guid.trim() ||
      guid.length > 4096 ||
      !Number.isSafeInteger(indexerId) ||
      indexerId < 1
    ) {
      throw new ProwlarrGrabError(400, 'Valid guid and positive integer indexerId are required.');
    }
    if (!this.baseUrl || !this.apiKey) {
      throw new ProwlarrGrabError(503, 'Prowlarr is not connected.');
    }

    const resolvedGuid = this.grabGuids.get(`${indexerId}:${guid}`)?.guid ?? guid;
    const sanitizedBase = this.baseUrl.replace(/\/$/, '');
    const timeoutSignal = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    try {
      const response = await this.upstream.fetch(`${sanitizedBase}/api/v1/search`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': this.apiKey,
        },
        body: JSON.stringify({ guid: resolvedGuid, indexerId }),
        signal: requestSignal,
      });

      if (response.status === 429) {
        await response.body?.cancel();
        throw new UpstreamPaused(retryAfterAt(response.headers.get('retry-after')));
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        throw new ProwlarrGrabError(502, 'Prowlarr rejected the API key.');
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new ProwlarrGrabError(502, `Prowlarr returned HTTP ${response.status}.`);
      }
      await response.body?.cancel();
      return { ok: true };
    } catch (error) {
      if (error instanceof UpstreamPaused || error instanceof ProwlarrGrabError) throw error;
      if (timeoutSignal.aborted && !signal?.aborted) {
        throw new ProwlarrGrabError(504, 'Prowlarr grab request timed out.', true);
      }
      const code = (error as { cause?: { code?: string } })?.cause?.code ?? '';
      throw new ProwlarrGrabError(
        502,
        'Could not reach Prowlarr to grab release.',
        INTERRUPTED_CODES.has(code),
      );
    }
  }

  async close(): Promise<void> {
    await this.indexerFlight?.promise;
  }
}

export type ProwlarrProbeResult =
  { ok: true; count: number } | { ok: false; error: string; missing?: string[] };

function probeFailureForStatus(status: number): string {
  return status === 401 || status === 403
    ? 'Prowlarr rejected the API key. Check PROWLARR_API_KEY and restart.'
    : 'Prowlarr returned an error. Check its URL, URL base and availability.';
}

/** Onboarding check: are the configured Prowlarr URL and key usable, and how many indexers? */
export async function probeProwlarr(
  env: Record<string, string | undefined>,
  upstream: UpstreamPolicy,
): Promise<ProwlarrProbeResult> {
  const missing = ['PROWLARR_BASE_URL', 'PROWLARR_API_KEY'].filter((key) => !env[key]);
  if (missing.length) {
    return {
      ok: false,
      missing,
      error: 'Update these values in .env / Compose and restart the service.',
    };
  }

  try {
    const baseUrl = prowlarrBaseUrl(env)!.replace(/\/$/, '');
    const response = await upstream.fetch(`${baseUrl}/api/v1/indexer`, {
      headers: { 'X-Api-Key': env.PROWLARR_API_KEY! },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return { ok: false, error: probeFailureForStatus(response.status) };

    const data = await readJson(response);
    if (!Array.isArray(data)) throw new Error('Expected array response');
    return { ok: true, count: parseProwlarrIndexers(data).length };
  } catch {
    return {
      ok: false,
      error:
        'Could not reach Prowlarr. Check PROWLARR_BASE_URL and container network access, then retry.',
    };
  }
}
