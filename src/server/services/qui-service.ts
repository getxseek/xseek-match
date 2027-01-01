import { defaultMatching, groupResults, type Result } from '../../domain/matching/group.js';
import { releaseLookupKey } from '../../domain/matching/release-key.js';
import { parseReleaseName } from '../../parser/parse-release-name.js';
import { commentEntries, trackerEntry } from '../../tracker-entry.js';
import { ExpiringCache, InFlight } from '../lib/caching.js';
import {
  ConnectionHttpError,
  postConnectionForm,
  postConnectionJson,
} from './connection-client.js';
import { ReplyLost } from './pinned-http.js';

export type QuiTorrentPayload =
  { kind: 'torrent'; data: Uint8Array; filename?: string } | { kind: 'magnet'; magnetUrl: string };

export interface QuiGrabTarget {
  kind: 'qui';
  connectionId: string;
  connectionName: string;
  instanceId: number;
  instanceName: string;
}

export class QuiGrabError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The torrent may have been added even though no usable reply came back. */
    readonly uncertain = false,
  ) {
    super(message);
    this.name = 'QuiGrabError';
  }
}

type QuiConnection = {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
};

type QuiClient = {
  id: number;
  name: string;
};

export type QuiPresence = {
  resultKey?: string;
  evidence?: 'entry' | 'release';
  hash: string;
  connectionId: string;
  instanceId: number;
  connection: string;
  client: string;
  state: 'seeding' | 'downloading' | 'paused' | 'checking' | 'present';
  url: string;
};

export type QuiRelease = {
  key: string;
  title: string;
  size: number;
  hash?: string;
  sourceUrl?: string;
};

type QuiRequest = (
  connection: QuiConnection,
  path: string,
  body?: unknown,
  maxBytes?: number,
) => Promise<unknown>;

function isValidInfoHash(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
}

function classifyQuiTorrentState(rawState: unknown, progress: unknown): QuiPresence['state'] {
  const normalized = String(rawState || '').toLowerCase();
  if (/check/.test(normalized)) return 'checking';
  if (/paused|stopped/.test(normalized)) return 'paused';
  if (/up$|uploading/.test(normalized) && Number(progress) >= 1) return 'seeding';
  if (/dl$|downloading|metadl/.test(normalized)) return 'downloading';
  return 'present';
}

function parseEnabledQuiClients(data: unknown): QuiClient[] {
  if (!Array.isArray(data)) throw new Error('Unexpected client response');
  return data
    .filter(
      (row) =>
        Number.isSafeInteger(row?.id) &&
        row.id > 0 &&
        typeof row.name === 'string' &&
        row.enabled !== false &&
        row.is_enabled !== false,
    )
    .slice(0, 33) as QuiClient[];
}

async function runConcurrentWorkers<T>(
  items: T[],
  maxConcurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(maxConcurrency, items.length) }, async () => {
      while (cursor < items.length) {
        const item = items[cursor++]!;
        await worker(item);
      }
    }),
  );
}

export function presenceRows(
  data: any,
  connection: QuiConnection,
  client: QuiClient,
  requested: Set<string>,
): QuiPresence[] {
  if (
    !data ||
    (!Array.isArray(data.torrents) && data.torrents !== null) ||
    Number(data.total) > requested.size
  ) {
    throw new Error('Unexpected torrent response');
  }

  return (data.torrents || []).flatMap((row: any) => {
    const matchedHashes = [row.hash, row.infohash_v1, row.infohash_v2]
      .filter(isValidInfoHash)
      .map((hash: string) => hash.toLowerCase())
      .filter((hash: string) => requested.has(hash));
    if (!matchedHashes.length) return [];

    const state = classifyQuiTorrentState(row.state, row.progress);
    const primaryHash = isValidInfoHash(row.hash) ? row.hash.toLowerCase() : matchedHashes[0];
    const instanceUrl = new URL(`${connection.baseUrl}/instances/${client.id}`);
    instanceUrl.searchParams.set('torrent', primaryHash);

    return matchedHashes.map((hash: string) => ({
      hash,
      connectionId: connection.id,
      instanceId: client.id,
      connection: connection.name,
      client: client.name.slice(0, 80),
      state,
      url: instanceUrl.href,
    }));
  });
}

export function matchQuiReleases(
  releases: QuiRelease[],
  torrents: any[],
  connection: QuiConnection,
  client: QuiClient,
): QuiPresence[] {
  const candidates = torrents
    .filter(
      (row) =>
        isValidInfoHash(row.hash) &&
        typeof row.name === 'string' &&
        row.name.length <= 1000 &&
        Number(row.size) > 0,
    )
    .map((row) => {
      const result: Result = {
        guid: row.hash,
        title: row.name,
        indexerId: -1,
        indexer: client.name,
        size: Number(row.size),
      };
      const parsed = parseReleaseName(result.title);
      return {
        row,
        result,
        parsed,
        key: releaseLookupKey(parsed),
        entries: commentEntries(row.comment),
      };
    });

  const matches: QuiPresence[] = [];

  for (const release of releases) {
    const result: Result = {
      guid: release.key,
      title: release.title,
      size: release.size,
      indexerId: 1,
      indexer: 'Search',
    };
    const parsed = parseReleaseName(result.title);
    const lookupKey = releaseLookupKey(parsed);

    for (const candidate of candidates) {
      const sourceEntry = trackerEntry(release.sourceUrl);
      const isEntryMatch = Boolean(sourceEntry && candidate.entries.has(sourceEntry));

      if (!isEntryMatch && (!lookupKey || lookupKey !== candidate.key)) continue;

      if (!isEntryMatch) {
        const grouped = groupResults(
          [result, candidate.result],
          defaultMatching,
          new Map([
            [result, parsed],
            [candidate.result, candidate.parsed],
          ]),
        );
        if (grouped.length !== 1 || grouped[0]!.evidence !== 'release') continue;
      }

      const context = presenceRows(
        { total: 1, torrents: [candidate.row] },
        connection,
        client,
        new Set([candidate.row.hash.toLowerCase()]),
      )[0];

      if (context) {
        matches.push({
          ...context,
          resultKey: release.key,
          evidence: isEntryMatch ? 'entry' : 'release',
        });
      }
    }
  }

  return matches;
}

export function validateReleases(value: unknown): QuiRelease[] {
  const isValidReleaseRow = (row: any): row is QuiRelease =>
    Boolean(row) &&
    typeof row.key === 'string' &&
    row.key.length <= 4096 &&
    typeof row.title === 'string' &&
    row.title.length > 0 &&
    row.title.length <= 1000 &&
    Number.isFinite(row.size) &&
    row.size >= 0 &&
    (row.hash === undefined || isValidInfoHash(row.hash)) &&
    (row.sourceUrl === undefined ||
      (typeof row.sourceUrl === 'string' && row.sourceUrl.length <= 4096));

  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 20 ||
    !value.every(isValidReleaseRow)
  ) {
    throw new Error('Provide up to 20 valid releases.');
  }
  return value;
}

export function validateHashes(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 100 ||
    !value.every(isValidInfoHash)
  ) {
    throw new Error('Provide up to 100 valid infohashes.');
  }
  return value;
}

/** Common words that match far more torrents than the title does. */
const QUI_STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'les', 'der', 'die', 'das']);
const QUI_NUMBERING_WORD = /^(?:s\d{1,3}(?:e\d{1,4})?|e\d{1,4}|\d{3,4}p|(?:19|20)\d{2})$/i;
const QUI_WORD = /[\p{L}\p{N}]{3,}/gu;

/**
 * The word qui is searched with: the longest word of the title that is not a common word,
 * season/episode tag, resolution or year, so qui returns few torrents beyond the release.
 * Falls back to the first word of the title, then of the first release name.
 */
export function quiSearchTerm(title: string, releases: QuiRelease[]): string | undefined {
  const words = title.match(QUI_WORD) ?? [];
  const specific = words.filter(
    (word) => !QUI_STOP_WORDS.has(word.toLowerCase()) && !QUI_NUMBERING_WORD.test(word),
  );
  const longest = specific.reduce<string | undefined>(
    (best, word) => (!best || word.length > best.length ? word : best),
    undefined,
  );
  return longest ?? words[0] ?? releases[0]?.title.match(QUI_WORD)?.[0];
}

export async function addTorrent(
  connection: QuiConnection,
  instanceId: number,
  payload: QuiTorrentPayload,
  postForm = postConnectionForm,
): Promise<{ ok: true }> {
  if (!Number.isSafeInteger(instanceId) || instanceId < 1) {
    throw new QuiGrabError(400, 'Valid positive integer instanceId is required.');
  }

  const form = new FormData();
  if (payload.kind === 'torrent') {
    const safeName = (payload.filename || 'release')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 120);
    const base = safeName || 'release';
    const filename = base.endsWith('.torrent') ? base : `${base}.torrent`;
    const copy = new Uint8Array(payload.data.byteLength);
    copy.set(payload.data);
    form.append('torrent', new Blob([copy], { type: 'application/x-bittorrent' }), filename);
  } else {
    if (!payload.magnetUrl.startsWith('magnet:')) {
      throw new QuiGrabError(400, 'Invalid magnet URL.');
    }
    form.append('urls', payload.magnetUrl);
  }

  try {
    await postForm(connection, `/api/instances/${instanceId}/torrents`, form);
    return { ok: true };
  } catch (error) {
    if (error instanceof QuiGrabError) throw error;
    if (error instanceof ConnectionHttpError) {
      if (error.statusCode === 429) throw new QuiGrabError(429, error.message);
      throw new QuiGrabError(502, error.message);
    }
    throw new QuiGrabError(
      502,
      error instanceof Error ? error.message : 'Could not send torrent to qui.',
      error instanceof ReplyLost,
    );
  }
}

/** `attention`: qui added the torrent but left it paused, for example after a failed check. */
export type CrossSeedOutcome = 'added' | 'exists' | 'attention';

const CROSS_SEED_ADDED = new Set(['added', 'added_hardlink', 'added_reflink']);
const CROSS_SEED_ATTENTION = new Set([
  'alignment_failed',
  'pause_failed',
  'partial_pool_registration_error',
]);
const CROSS_SEED_FAILURES: Record<string, string> = {
  no_match: 'qui found no matching torrent.',
  rejected: 'qui rejected the match.',
  blocked: "This torrent is on qui's blocklist.",
  requires_hardlink_reflink: 'This needs hardlink or reflink mode in qui.',
  below_threshold: 'Too little of the data matches.',
  skipped_recheck: 'This needs a recheck, which qui is set to skip.',
  skipped_recheck_fix_tag: 'This needs a recheck, which qui is set to skip.',
  skipped_unsafe_pieces: 'The files do not match.',
  content_mismatch: 'The files do not match.',
  size_mismatch: 'The files do not match.',
  path_conflict: 'The files conflict with an existing path.',
};

function crossSeedOutcome(data: unknown): CrossSeedOutcome {
  const reply = data as { success?: unknown; results?: unknown } | null;
  if (!reply || typeof reply.success !== 'boolean') {
    throw new QuiGrabError(502, 'Unexpected response from qui.', true);
  }
  const statuses = (Array.isArray(reply.results) ? reply.results : []).map((row) =>
    String(row?.status ?? ''),
  );
  if (statuses.some((status) => CROSS_SEED_ADDED.has(status))) return 'added';
  if (statuses.some((status) => CROSS_SEED_ATTENTION.has(status))) return 'attention';
  if (reply.success) return 'added';
  if (statuses.includes('exists')) return 'exists';
  const status = statuses[0] ?? 'no_match';
  throw new QuiGrabError(
    409,
    Object.hasOwn(CROSS_SEED_FAILURES, status)
      ? CROSS_SEED_FAILURES[status]!
      : 'qui could not add it. Check the qui logs.',
  );
}

/**
 * Asks qui to add the torrent against data the client already has. qui matches the files and
 * applies its own cross-seed settings (category, tags, resume). It answers after injecting, which
 * can take longer than an ordinary request.
 */
export async function crossSeedTorrent(
  connection: QuiConnection,
  instanceId: number,
  payload: QuiTorrentPayload,
  postJson = postConnectionJson,
): Promise<CrossSeedOutcome> {
  if (payload.kind !== 'torrent') {
    throw new QuiGrabError(400, 'Cross-seeding needs a torrent file, not a magnet link.');
  }
  let reply: unknown;
  try {
    reply = await postJson(
      connection,
      '/api/cross-seed/apply',
      { torrentData: Buffer.from(payload.data).toString('base64'), instanceIds: [instanceId] },
      { maxBytes: 8_388_608, timeoutMs: 60_000 },
    );
  } catch (error) {
    if (error instanceof ConnectionHttpError) {
      const { statusCode } = error;
      if (statusCode === 429) throw new QuiGrabError(429, error.message);
      if (statusCode === 401 || statusCode === 403) {
        throw new QuiGrabError(502, 'The qui API key needs the Cross-seed run permission.');
      }
      if (statusCode === 404 || statusCode === 405) {
        throw new QuiGrabError(502, 'This qui version cannot cross-seed through its API.');
      }
      if (statusCode === 400) throw new QuiGrabError(409, 'qui could not match this torrent.');
      throw new QuiGrabError(502, `qui returned HTTP ${statusCode}.`);
    }
    if (error instanceof ReplyLost) {
      throw new QuiGrabError(502, 'No reply from qui. It is safe to retry.', true);
    }
    throw new QuiGrabError(502, error instanceof Error ? error.message : 'Could not reach qui.');
  }
  return crossSeedOutcome(reply);
}

export class QuiFeatures {
  private cache = new ExpiringCache<string, any>(100);
  private loads = new InFlight<string, any>();
  /** Loads counted against the busy limit; client-list loads are not. */
  private limitedLoads = 0;
  /** Bumped by clear(); loads that started before a clear must not repopulate the cache. */
  private revision = 0;

  constructor(private request: QuiRequest) {}

  clear(): void {
    this.revision++;
    this.cache.clear();
  }

  close(): Promise<void> {
    return this.loads.settled();
  }

  /**
   * `limited: false` is for the small client list, one per connection, which presence
   * checks load from inside their own admitted load; counting it would refuse them.
   */
  private async cached<T>(
    key: string,
    ttlMs: number,
    load: () => Promise<T>,
    limited = true,
  ): Promise<T> {
    const saved = this.cache.get(key);
    if (saved !== undefined) return saved;

    const active = this.loads.get(key);
    if (active) return active;
    if (limited && this.limitedLoads >= 8) {
      throw new Error('qui is busy. Try again shortly.');
    }

    const startRevision = this.revision;
    if (limited) this.limitedLoads++;
    return this.loads.run(key, async () => {
      try {
        const value = await load();
        if (startRevision === this.revision) this.cache.set(key, value, ttlMs);
        return value;
      } finally {
        if (limited) this.limitedLoads--;
      }
    });
  }

  private fetchClients(connection: QuiConnection): Promise<QuiClient[]> {
    const cacheKey = JSON.stringify([
      'clients',
      connection.id,
      connection.baseUrl,
      connection.apiKey,
    ]);
    return this.cached(
      cacheKey,
      30_000,
      async () => parseEnabledQuiClients(await this.request(connection, '/api/instances')),
      false,
    );
  }

  async listTargets(connections: QuiConnection[]): Promise<{
    targets: QuiGrabTarget[];
    failed: Array<{ connectionId: string; connectionName: string }>;
  }> {
    const targets: QuiGrabTarget[] = [];
    const failed: Array<{ connectionId: string; connectionName: string }> = [];

    const results = await Promise.allSettled(
      connections.slice(0, 8).map(async (connection) => {
        const clients = await this.fetchClients(connection);
        return clients.slice(0, 32).map((client) => ({
          kind: 'qui' as const,
          connectionId: connection.id,
          connectionName: connection.name,
          instanceId: client.id,
          instanceName: client.name.slice(0, 80),
        }));
      }),
    );

    results.forEach((result, index) => {
      const connection = connections[index]!;
      if (result.status === 'fulfilled') {
        targets.push(...result.value);
      } else {
        failed.push({ connectionId: connection.id, connectionName: connection.name });
      }
    });

    return { targets, failed };
  }

  async hasEnabledClient(connection: QuiConnection, instanceId: number): Promise<boolean> {
    const clients = await this.fetchClients(connection);
    return clients.some((client) => client.id === instanceId);
  }

  async presence(connections: QuiConnection[], hashes: string[]) {
    const wantedHashes = [...new Set(hashes.map((hash) => hash.toLowerCase()))].sort();

    const responses = await Promise.allSettled(
      connections.slice(0, 4).map((connection) => {
        const cacheKey = JSON.stringify([
          'presence',
          connection.id,
          connection.baseUrl,
          connection.apiKey,
          wantedHashes,
        ]);

        return this.cached(cacheKey, 30_000, async () => {
          const clients = await this.fetchClients(connection);
          const scanClients = clients.slice(0, 32);
          const matches: QuiPresence[] = [];
          let failed = Math.max(0, clients.length - 32);

          await runConcurrentWorkers(scanClients, 3, async (client) => {
            try {
              const filters = encodeURIComponent(JSON.stringify({ hashes: wantedHashes }));
              const data = await this.request(
                connection,
                `/api/instances/${client.id}/torrents?limit=100&prefer=stale&filters=${filters}`,
                undefined,
                2_097_152,
              );
              matches.push(...presenceRows(data, connection, client, new Set(wantedHashes)));
            } catch {
              failed++;
            }
          });

          return { matches, failed };
        });
      }),
    );

    return {
      ok: true,
      matches: responses.flatMap((response) =>
        response.status === 'fulfilled' ? response.value.matches : [],
      ),
      failed: responses.reduce(
        (count, response) => count + (response.status === 'fulfilled' ? response.value.failed : 1),
        0,
      ),
      configured: connections.length > 0,
    };
  }

  private async fetchClientReleaseTorrents(
    connection: QuiConnection,
    client: QuiClient,
    searchTerm: string,
  ): Promise<{ torrents: any[]; truncated: boolean }> {
    const cacheKey = JSON.stringify([
      'releases',
      connection.id,
      connection.baseUrl,
      connection.apiKey,
      client.id,
      searchTerm.toLowerCase(),
    ]);

    return this.cached(cacheKey, 30_000, async () => {
      const torrents: any[] = [];
      let total = 0;

      for (let page = 0; page < 2; page++) {
        const data = (await this.request(
          connection,
          `/api/instances/${client.id}/torrents?limit=200&prefer=stale&page=${page}&search=${encodeURIComponent(searchTerm)}`,
          undefined,
          4_194_304,
        )) as any;

        if (!data || (!Array.isArray(data.torrents) && data.torrents !== null)) {
          throw new Error('Unexpected torrent list response');
        }

        const rows = data.torrents || [];
        torrents.push(
          ...rows.map((row: any) => ({
            hash: row.hash,
            infohash_v1: row.infohash_v1,
            infohash_v2: row.infohash_v2,
            name: row.name,
            size: row.size,
            state: row.state,
            progress: row.progress,
            comment: typeof row.comment === 'string' ? row.comment.slice(0, 16_384) : undefined,
          })),
        );

        total = Number(data.total) || 0;
        if (torrents.length >= total || !rows.length) break;
      }

      return { torrents, truncated: total > torrents.length };
    });
  }

  async releasePresence(connections: QuiConnection[], releases: QuiRelease[], title: string) {
    const searchTerm = quiSearchTerm(title, releases);
    const matches: QuiPresence[] = [];

    if (!searchTerm) {
      return {
        ok: true,
        matches,
        failed: 0,
        truncated: false,
        configured: connections.length > 0,
      };
    }

    let failed = 0;
    let truncated = connections.length > 4;

    for (const connection of connections.slice(0, 4)) {
      try {
        const clients = await this.fetchClients(connection);
        if (clients.length > 32) truncated = true;
        const scanClients = clients.slice(0, 32);

        await runConcurrentWorkers(scanClients, 3, async (client) => {
          try {
            const saved = await this.fetchClientReleaseTorrents(connection, client, searchTerm);
            truncated ||= saved.truncated;
            matches.push(...matchQuiReleases(releases, saved.torrents, connection, client));
          } catch {
            failed++;
          }
        });
      } catch {
        failed++;
      }
    }

    const deduplicated = new Map<string, QuiPresence>();
    for (const match of matches) {
      const key = JSON.stringify([match.resultKey, match.url]);
      if (!deduplicated.has(key) || match.evidence === 'entry') {
        deduplicated.set(key, match);
      }
    }

    return {
      ok: true,
      matches: [...deduplicated.values()],
      failed,
      truncated,
      configured: connections.length > 0,
    };
  }
}
