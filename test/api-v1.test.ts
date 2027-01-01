import { ApiKeyStore } from '../src/server/storage/api-key-store';
import { Integrations } from '../src/server/services/integrations-service';
import { describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApiKeys } from '../src/server/services/api-key-service';
import { parseApiSearch } from '../src/server/services/api-v1-operations';
import { SearchService } from '../src/server/services/search-service';
import { ProwlarrService } from '../src/server/services/prowlarr-service';
import { SearchCacheStore } from '../src/server/storage/search-cache-store';
import { API_SCOPES as scopes } from '../src/contracts/api-v1';
import { machineApiFixture as fixture } from './machine-api-fixture';

describe('API v1 boundary', () => {
  it('accepts only bearer keys and never falls back to owner cookies or grants internal access', async () => {
    const f = await fixture();
    for (const init of [
      {},
      { headers: { Cookie: f.headers.Cookie } },
      { headers: { Cookie: f.headers.Cookie, Authorization: 'Basic wrong' } },
    ] as RequestInit[]) {
      const response = await f.native(f.base + '/api/v1/me', init);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('Bearer');
      expect((await response.json()).error.requestId).toBe(response.headers.get('x-request-id'));
    }
    expect(
      (await f.request('/api/match/integrations', { headers: { Cookie: f.headers.Cookie } }))
        .status,
    ).toBe(401);
    expect(
      (await f.request('/api/auth/status', { headers: { Cookie: f.headers.Cookie } })).status,
    ).toBe(401);
    expect((await f.request('/api/v1/me')).status).toBe(200);
    expect(
      (await f.request('/api/v1/me', { headers: { Authorization: `bearer ${f.token}` } })).status,
    ).toBe(200);
  });
  it('enforces scopes, revocation, expiry, hashes and the show-once management contract', async () => {
    const f = await fixture();
    const created = await f.manage({
      action: 'create',
      name: 'titles only',
      scopes: ['titles:read'],
      password: 'fixture-password',
    });
    const limited = await created.json();
    expect(
      (
        await f.request(
          '/api/v1/search',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{"query":"Show"}',
          },
          limited.token,
        )
      ).status,
    ).toBe(403);
    const listing = await (
      await f.native(f.base + '/api/auth/keys', { headers: f.headers })
    ).json();
    expect(JSON.stringify(listing)).not.toContain(f.token);
    expect(JSON.stringify(listing)).not.toContain('digest');
    const db = new DatabaseSync(join(f.dir, 'match.sqlite'));
    const row = db.prepare('SELECT digest FROM api_keys WHERE id = ?').get(f.key.id) as {
      digest: string;
    };
    expect(row.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(row.digest).not.toContain(f.token.split('.')[1]);
    db.prepare('UPDATE api_keys SET expires = ? WHERE id = ?').run(Date.now() - 1, limited.key.id);
    db.close();
    expect((await f.request('/api/v1/me', {}, limited.token)).status).toBe(401);
    expect(
      (await f.manage({ action: 'revoke', id: f.key.id, password: 'fixture-password' })).status,
    ).toBe(200);
    expect((await f.request('/api/v1/me')).status).toBe(401);
  });
  it('preserves CSRF/origin checks and requires password re-verification for key changes', async () => {
    const f = await fixture();
    const input = { action: 'create', name: 'blocked', scopes, password: 'fixture-password' };
    expect((await f.manage(input, { Origin: 'https://foreign.test' })).status).toBe(403);
    expect((await f.manage(input, { 'X-CSRF-Token': 'wrong' })).status).toBe(403);
    expect((await f.manage({ ...input, password: 'incorrect' })).status).toBe(401);
    expect(
      (await f.request('/api/v1/me', { headers: { Origin: 'https://foreign.test' } })).status,
    ).toBe(403);
  });
  it('shares browser search cache and returns bounded safe DTOs and honest completeness', async () => {
    const f = await fixture();
    const response = await f.request('/api/v1/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'Show', limit: 1 }),
    });
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.data.results).toHaveLength(1);
    expect(data.meta.completeness).toBe('unknown');
    expect(data.meta.cached).toBe(false);
    expect(JSON.stringify(data)).not.toContain('NEVER_EXPOSE');
    expect(data.data.results[0].id).toMatch(/^[a-f0-9]{64}$/);
    const ui = await f.native(f.base + '/api/match/search?q=Show', {
      headers: { Cookie: f.headers.Cookie },
    });
    expect((await ui.json()).cached).toBe(true);
    expect(f.upstreamCalls()).toBe(1);
    const discovery = await (await f.request('/api/v1/indexers')).json();
    expect(discovery.data.indexers[0].id).toBe(1);
    expect(JSON.stringify(discovery)).not.toContain('private-tracker');
  });
  it.each([
    ['tvdb', undefined],
    ['tvdb', 999],
    ['release', undefined],
    ['release', 999],
  ] as const)(
    'accepts 200 query characters with %s numbering and episode %s',
    async (numbering, episode) => {
      let calls = 0;
      const f = await fixture(async () => {
        if (++calls === 1 && numbering === 'tvdb') return Response.json([]);
      });
      const query = 'X'.repeat(200);
      const suffix = ` S999${episode === undefined ? '' : 'E999'}`;
      const expectedQuery =
        numbering === 'release'
          ? query + suffix
          : `${query} {tvdbid:123} {season:999}${episode === undefined ? '' : ' {episode:999}'}`;
      const search = (text: string) =>
        f.request('/api/v1/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: text,
            numbering,
            selection: {
              mediaType: 'tv',
              ids: { tvdb: 123 },
              season: 999,
              episode,
            },
          }),
        });
      const response = await search(query);
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.meta.effectiveQuery).toBe(expectedQuery);
      expect(data.meta.textFallback).toBe(numbering === 'tvdb');
      expect(f.searchUrls[0]!.searchParams.get('query')).toBe(expectedQuery);
      expect(f.searchUrls[0]!.searchParams.get('type')).toBe(
        numbering === 'tvdb' ? 'tvsearch' : 'search',
      );
      if (numbering === 'tvdb') {
        expect(f.searchUrls[1]!.searchParams.get('query')).toBe(query + suffix);
        expect(f.searchUrls[1]!.searchParams.get('type')).toBe('search');
      }
      expect((await (await search(query)).json()).meta.cached).toBe(true);
      expect((await search(query + 'X')).status).toBe(400);
      const browser = await f.native(
        f.base +
          '/api/match/search?' +
          new URLSearchParams({
            q: query + suffix,
            kind: 'sonarr',
            id: '123',
            numbering,
          }),
        { headers: { Cookie: f.headers.Cookie } },
      );
      expect(browser.status).toBe(400);
      expect(f.upstreamCalls()).toBe(numbering === 'tvdb' ? 2 : 1);
    },
  );
  it.each(['tvdb', 'release'])(
    'shares numbered %s API searches with the browser cache',
    async (numbering) => {
      const f = await fixture();
      const response = await f.request('/api/v1/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'Show',
          numbering,
          selection: {
            mediaType: 'tv',
            ids: { tvdb: 123 },
            season: 1,
            episode: 2,
          },
        }),
      });
      expect(response.status).toBe(200);
      const browser = await f.native(
        f.base + `/api/match/search?q=Show%20S01E02&kind=sonarr&id=123&numbering=${numbering}`,
        {
          headers: { Cookie: f.headers.Cookie },
        },
      );
      expect(browser.status).toBe(200);
      expect((await browser.json()).cached).toBe(true);
      expect(f.upstreamCalls()).toBe(1);
    },
  );
  it('records API and browser searches once each and deduplicates cached overlap samples', async () => {
    const f = await fixture(undefined, [1, 2]);
    const statistics = async () =>
      (
        await f.native(f.base + '/api/match/statistics', {
          headers: { Cookie: f.headers.Cookie },
        })
      ).json();
    const search = () =>
      f.request('/api/v1/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'Show',
          selection: { mediaType: 'tv', ids: { tvdb: 123 } },
          limit: 1,
        }),
      });
    expect((await search()).status).toBe(200);
    const first = await statistics();
    expect(first.counts).toMatchObject({ searches: 1, liveSearches: 1, enriched: 1 });
    await vi.waitFor(async () => {
      expect((await statistics()).overlap).toEqual([
        expect.objectContaining({ aId: 1, bId: 2, total: 1, evidence: 'hash' }),
      ]);
    });
    expect((await search()).status).toBe(200);
    expect(
      (
        await f.native(f.base + '/api/match/search?q=Show&kind=sonarr&id=123', {
          headers: { Cookie: f.headers.Cookie },
        })
      ).status,
    ).toBe(200);
    const final = await statistics();
    expect(final.counts).toMatchObject({ searches: 3, liveSearches: 1, cacheHits: 2, enriched: 3 });
    expect(
      final.timings.find((timing: { operation: string }) => timing.operation === 'durationMs')
        .count,
    ).toBe(3);
    expect(final.overlap).toEqual([
      expect.objectContaining({ aId: 1, bId: 2, total: 1, evidence: 'hash' }),
    ]);
    expect(f.upstreamCalls()).toBe(1);
  });
  it('returns stable method/body/input/dependency errors and bounds key budgets', async () => {
    const f = await fixture();
    const method = await f.request('/api/v1/search');
    expect(method.status).toBe(405);
    expect(method.headers.get('allow')).toBe('POST');
    expect((await f.request('/api/v1/unknown')).status).toBe(404);
    for (const headers of [{}, { Origin: 'https://foreign.test' }] as Record<string, string>[]) {
      const root = await f.request('/api/v1', { method: 'POST', headers });
      expect(root.status).toBe(404);
      expect((await root.json()).error.code).toBe('not_found');
      expect(root.headers.get('x-request-id')).toBeTruthy();
    }
    expect((await f.request('/api/v1/search', { method: 'POST', body: '{}' })).status).toBe(415);
    const post = (body: string, path = '/api/v1/search') =>
      f.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    expect((await post('{bad')).status).toBe(400);
    expect((await post(JSON.stringify({ query: 'Show', unknown: true }))).status).toBe(400);
    expect((await post(JSON.stringify({ query: 'x'.repeat(20_000) }))).status).toBe(413);
    expect((await post('{"query":"Show","indexerIds":[999]}')).status).toBe(400);
    expect((await post('{"query":"Show","mediaType":"tv"}', '/api/v1/titles/lookup')).status).toBe(
      503,
    );
    let response = await f.request('/api/v1/me');
    for (let i = 0; i < 31 && response.status !== 429; i++)
      response = await f.request('/api/v1/me');
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBeTruthy();
  });
});
it('maps typed title identity and rejects invalid or conflicting numbering', () => {
  const parsed = parseApiSearch({
    query: 'Example',
    selection: { mediaType: 'tv', ids: { tvdb: 123 }, season: 1, episode: 2 },
  });
  expect(parsed.params.get('q')).toBe('Example');
  expect(parsed.tvNumbering).toEqual({ season: 1, episode: 2 });
  expect(parsed.params.get('id')).toBe('123');
  for (const input of [
    { query: 'Example', selection: { mediaType: 'tv', ids: { tmdb: 123 } } },
    { query: 'Example', selection: { mediaType: 'movie', ids: { tmdb: 123 }, season: 1 } },
    { query: 'Example S02', selection: { mediaType: 'tv', ids: { tvdb: 123 }, season: 1 } },
    { query: 'Example', indexerIds: [] },
  ])
    expect(() => parseApiSearch(input)).toThrow();
});
it('keeps existing feature tables and keys across repeated initialization', () => {
  const db = new DatabaseSync(':memory:');
  const keys = new ApiKeys(db);
  const created = keys.create({ name: 'test', scopes: ['search:read'], expiresAt: null });
  const second = new ApiKeys(db);
  expect(second.authenticate(`Bearer ${created.token}`)?.name).toBe('test');
  expect(second.authenticate('Bearer ' + 'x'.repeat(1000))).toBeUndefined();
  second.revokeAll();
  expect(keys.authenticate(`Bearer ${created.token}`)).toBeUndefined();
  db.close();
});
it('refuses to revoke an unknown key and records one event per revocation', () => {
  const db = new DatabaseSync(':memory:');
  const keys = new ApiKeys(db);
  const created = keys.create({ name: 'test', scopes: ['search:read'] });
  expect(() => keys.revoke('0'.repeat(24))).toThrow('Choose a key.');
  keys.revoke(created.key.id);
  keys.revoke(created.key.id);
  const events = db.prepare("SELECT key_id FROM api_key_events WHERE action = 'revoked'").all();
  expect(events).toEqual([{ key_id: created.key.id }]);
  db.close();
});

it('sanitizes title DTOs, exposes partial availability and preserves typed lookup-to-search IDs', async () => {
  const f = await fixture();
  const spy = vi.spyOn(Integrations.prototype, 'execute').mockResolvedValue({
    matches: [
      {
        kind: 'sonarr',
        id: 123,
        title: 'Example',
        year: 2026,
        aliases: ['Alias'],
        source: 'PRIVATE_SOURCE',
        sources: ['PRIVATE_SOURCE'],
        libraryPath: 'PRIVATE_PATH',
      },
    ],
    failed: 1,
    instances: 2,
    enrichmentPending: true,
  });
  const lookup = () =>
    f.request('/api/v1/titles/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"query":"Example","mediaType":"all"}',
    });
  const response = await lookup();
  expect(response.status).toBe(200);
  const data = await response.json();
  expect(data.meta.warnings[0].code).toBe('lookup_partial');
  expect(data.meta.enrichmentPending).toBe(true);
  expect(JSON.stringify(data)).not.toContain('PRIVATE_');
  const title = data.data.matches[0];
  expect(title.ids.tvdb).toBe(123);
  expect(
    parseApiSearch({
      query: title.title,
      selection: { mediaType: title.mediaType, ids: title.ids },
    }).params.get('kind'),
  ).toBe('sonarr');
  spy.mockResolvedValue({ matches: [], failed: 2, instances: 2 });
  expect((await lookup()).status).toBe(502);
});
it('shares browser/API live work and disconnecting one waiter preserves the remaining search', async () => {
  let release!: () => void;
  let entered = false;
  let upstreamSignal: AbortSignal | null | undefined;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await fixture(async (signal) => {
    entered = true;
    upstreamSignal = signal;
    await ready;
  });
  const controller = new AbortController();
  const api = f
    .request('/api/v1/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"query":"Shared"}',
      signal: controller.signal,
    })
    .catch(() => null);
  await vi.waitFor(() => expect(entered).toBe(true));
  const ui = f.native(f.base + '/api/match/search?q=Shared', {
    headers: { Cookie: f.headers.Cookie },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const busy = await f.request('/api/v1/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"query":"Other"}',
  });
  expect(busy.status).toBe(429);
  controller.abort();
  await api;
  expect(upstreamSignal?.aborted).toBe(false);
  release();
  expect((await ui).status).toBe(200);
  expect(f.upstreamCalls()).toBe(1);
  const stats = await (
    await f.native(f.base + '/api/match/statistics', {
      headers: { Cookie: f.headers.Cookie },
    })
  ).json();
  expect(stats.counts).toMatchObject({ searches: 1, failed: 1, liveSearches: 1 });
});

it('counts each coalesced caller and records one overlap sample', async () => {
  let release!: () => void;
  let entered = false;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await fixture(async () => {
    entered = true;
    await ready;
  }, [1, 2]);
  const api = f.request('/api/v1/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"query":"Shared"}',
  });
  await vi.waitFor(() => expect(entered).toBe(true));
  const ui = f.native(f.base + '/api/match/search?q=Shared', {
    headers: { Cookie: f.headers.Cookie },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  expect((await api).status).toBe(200);
  expect((await ui).status).toBe(200);
  await vi.waitFor(async () => {
    const stats = await (
      await f.native(f.base + '/api/match/statistics', {
        headers: { Cookie: f.headers.Cookie },
      })
    ).json();
    expect(stats.counts).toMatchObject({ searches: 2, liveSearches: 1 });
    expect(stats.overlap).toEqual([expect.objectContaining({ aId: 1, bId: 2, total: 1 })]);
  });
  expect(f.upstreamCalls()).toBe(1);
});

it('does not start a search or spend its budget after disconnecting during indexer discovery', async () => {
  const api = await fixture();
  const controller = new AbortController();
  let releaseIndexers!: (indexers: Awaited<ReturnType<ProwlarrService['getIndexers']>>) => void;
  const indexers = new Promise<Awaited<ReturnType<ProwlarrService['getIndexers']>>>((resolve) => {
    releaseIndexers = resolve;
  });
  let requested!: () => void;
  const metadataRequested = new Promise<void>((resolve) => {
    requested = resolve;
  });
  vi.spyOn(ProwlarrService.prototype, 'getIndexers').mockImplementation(() => {
    requested();
    return indexers;
  });
  const search = vi.spyOn(SearchService.prototype, 'search');
  const budget = vi.spyOn(ApiKeys.prototype, 'consumeRequestBudget');
  const disconnected = new Promise<void>((resolve) => {
    api.app.once('request', (_req, res) => res.once('close', resolve));
  });
  const request = api
    .request('/api/v1/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'Show', indexerIds: [1] }),
      signal: controller.signal,
    })
    .catch(() => undefined);
  await metadataRequested;
  controller.abort();
  await disconnected;
  releaseIndexers([{ id: 1, name: 'Fixture', available: true, origin: null, categories: [] }]);
  await request;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(search).not.toHaveBeenCalled();
  expect(budget.mock.calls.some(([, kind]) => kind === 'live-search')).toBe(false);
  expect(api.upstreamCalls()).toBe(0);
});

it('does not start upstream work when the caller disconnects during the cache lookup', async () => {
  const api = await fixture();
  const controller = new AbortController();
  let searchSignal: AbortSignal | undefined;
  let searchPromise: ReturnType<SearchService['search']> | undefined;
  const originalSearch = SearchService.prototype.search;
  vi.spyOn(SearchService.prototype, 'search').mockImplementation(function (
    this: SearchService,
    ...args
  ) {
    searchSignal = args[1];
    searchPromise = originalSearch.apply(this, args);
    return searchPromise;
  });
  vi.spyOn(SearchCacheStore.prototype, 'readSearch').mockImplementation(async () => {
    controller.abort();
    await vi.waitFor(() => expect(searchSignal?.aborted).toBe(true));
    return null;
  });
  await api
    .request('/api/v1/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"query":"Disconnect during cache read"}',
      signal: controller.signal,
    })
    .catch(() => undefined);
  await vi.waitFor(() => expect(searchPromise).toBeDefined());
  await expect(searchPromise).rejects.toMatchObject({ code: 'request_cancelled' });
  expect(api.upstreamCalls()).toBe(0);
});

it('sends an explicit positive indexer set even when it includes every known indexer', async () => {
  const f = await fixture();
  const response = await f.request('/api/v1/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"query":"Explicit","indexerIds":[1]}',
  });
  expect(response.status).toBe(200);
  expect(f.searchUrls[0]!.searchParams.getAll('indexerIds')).toEqual(['1']);
  const ui = await f.native(f.base + '/api/match/search?q=Explicit', {
    headers: { Cookie: f.headers.Cookie },
  });
  expect((await ui.json()).cached).toBe(false);
  expect(f.upstreamCalls()).toBe(2);
});

it('rejects key creation when owner credentials change between verification and the protected write', async () => {
  const api = await fixture();
  const originalCreate = ApiKeyStore.prototype.create;
  vi.spyOn(ApiKeyStore.prototype, 'create').mockImplementation(function (
    this: ApiKeyStore,
    row,
    beforeWrite,
  ) {
    const resetConnection = new DatabaseSync(join(api.dir, 'match.sqlite'));
    resetConnection
      .prepare('UPDATE owner SET password = ? WHERE id = 1')
      .run('changed-by-cli-reset');
    resetConnection.close();
    return originalCreate.call(this, row, beforeWrite);
  });
  const response = await api.manage({
    action: 'create',
    name: 'stale verification',
    scopes,
    password: 'fixture-password',
  });
  expect(response.status).toBe(401);
  const listing = await api.native(api.base + '/api/auth/keys', { headers: api.headers });
  expect((await listing.json()).keys).toHaveLength(1);
});

describe('API v1 read-only additions', () => {
  const post = (body: object): RequestInit => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const connect = (...kinds: string[]) =>
    vi
      .spyOn(Integrations.prototype, 'list')
      .mockReturnValue(
        kinds.map((kind) => ({ kind, enabled: true })) as ReturnType<Integrations['list']>,
      );

  it('groups copies of a release and shares the cache with a flat search', async () => {
    const f = await fixture(undefined, [1, 2]);
    const response = await f.request('/api/v1/search/groups', post({ query: 'Show' }));
    expect(response.status).toBe(200);
    const { data, meta } = await response.json();
    expect(data.groups).toHaveLength(1);
    expect(data.groups[0]).toMatchObject({ title: 'Show.S01', evidence: 'hash', indexerCount: 2 });
    expect(data.groups[0].releases).toHaveLength(2);
    expect(data.groups[0].releases[0].freeleech).toBe(false);
    expect(meta).toMatchObject({ totalGroups: 1, totalReleases: 2, truncated: false });
    expect(JSON.stringify(data)).not.toContain('NEVER_EXPOSE');
    const flat = await (await f.request('/api/v1/search', post({ query: 'Show' }))).json();
    expect(flat.meta.cached).toBe(true);
    expect(f.upstreamCalls()).toBe(1);
    expect(
      (await f.request('/api/v1/search/groups', post({ query: 'Show', limit: 201 }))).status,
    ).toBe(400);
  });

  it('gives each new operation its own scope', async () => {
    const f = await fixture();
    const old = await (
      await f.manage({
        action: 'create',
        name: 'older key',
        scopes: ['search:read', 'titles:read', 'indexers:read'],
        password: 'fixture-password',
      })
    ).json();
    for (const [path, init] of [
      ['/api/v1/accounts', {}],
      ['/api/v1/torrents/presence', post({ hashes: ['0'.repeat(40)] })],
      ['/api/v1/statistics/overlap', {}],
    ] as const) {
      const response = await f.request(path, init, old.token);
      expect(response.status).toBe(403);
      expect((await response.json()).error.code).toBe('insufficient_scope');
    }
  });

  it('returns tracker accounts without connection details', async () => {
    const f = await fixture();
    expect((await f.request('/api/v1/accounts')).status).toBe(503);
    connect('yata');
    const execute = vi.spyOn(Integrations.prototype, 'execute').mockResolvedValue({
      accounts: [
        {
          indexerId: 1,
          connection: 'PRIVATE_SOURCE',
          name: 'Fixture',
          status: 'ok',
          ratio: 2.5,
          updatedAt: 1_700_000_000,
        },
      ],
      unmatched: [{ connection: 'PRIVATE_SOURCE', name: 'Elsewhere' }],
      failed: ['PRIVATE_SOURCE'],
    });
    const body = await (await f.request('/api/v1/accounts')).json();
    expect(body.data.accounts).toEqual([
      { indexerId: 1, name: 'Fixture', status: 'ok', ratio: 2.5, updatedAt: 1_700_000_000_000 },
    ]);
    expect(body.meta.warnings.map((warning: { code: string }) => warning.code)).toEqual([
      'accounts_partial',
      'accounts_unmatched',
    ]);
    expect(JSON.stringify(body)).not.toContain('PRIVATE_');
    execute.mockResolvedValue({ accounts: [], unmatched: [], failed: ['PRIVATE_SOURCE'] });
    expect((await f.request('/api/v1/accounts')).status).toBe(502);
  });

  it('checks torrents by hash and by release without exposing client addresses', async () => {
    const f = await fixture();
    const hash = '0'.repeat(40);
    const presence = (body: object) => f.request('/api/v1/torrents/presence', post(body));
    expect((await presence({ hashes: [hash] })).status).toBe(503);
    connect('qui');
    const match = {
      hash,
      client: 'Box',
      state: 'seeding',
      connection: 'PRIVATE_SOURCE',
      url: 'http://PRIVATE_HOST',
    };
    const execute = vi
      .spyOn(Integrations.prototype, 'execute')
      .mockImplementation(async (input) =>
        input.action === 'presence'
          ? { matches: [match], failed: 1 }
          : { matches: [{ ...match, resultKey: '0', evidence: 'release' }], failed: 0 },
      );
    const body = await (
      await presence({
        hashes: [hash],
        title: 'Show',
        releases: [{ title: 'Show.S01', size: 100 }],
      })
    ).json();
    expect(body.data.matches).toEqual([
      { evidence: 'hash', hash, client: 'Box', state: 'seeding' },
      { evidence: 'release', release: 0, hash, client: 'Box', state: 'seeding' },
    ]);
    expect(body.meta.warnings[0].code).toBe('presence_partial');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_');
    execute.mockClear();
    for (const invalid of [
      {},
      { hashes: ['nope'] },
      { hashes: [] },
      { releases: [{ title: 'Show.S01', size: 100 }] },
      { title: 'Show', releases: [{ size: 100 }] },
      { title: 'Show', releases: [{ title: 'Show.S01', size: 100, extra: 1 }] },
    ])
      expect((await presence(invalid)).status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });

  it('reports tracker overlap up to a limit', async () => {
    const f = await fixture(undefined, [1, 2, 3]);
    await f.request('/api/v1/search', post({ query: 'Show' }));
    await vi.waitFor(async () => {
      const body = await (await f.request('/api/v1/statistics/overlap?limit=2')).json();
      expect(body.data.pairs).toHaveLength(2);
      expect(body.data.pairs[0]).toMatchObject({ shared: 1, evidence: 'hash' });
      expect(body.meta.truncated).toBe(true);
    });
    for (const query of ['limit=0', 'limit=abc', 'other=1'])
      expect((await f.request(`/api/v1/statistics/overlap?${query}`)).status).toBe(400);
  });
});
