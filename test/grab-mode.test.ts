import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultGrabTarget,
  grabModeDefault,
  grabModeEnabled,
  grabModeKey,
  grabTargetKey,
  grabTargetPreference,
  validPreference,
} from '../src/contracts/preferences';
import { createApp } from '../src/server/http';
import { hashResultGuid } from '../src/server/lib/prowlarr-results';
import { ActivityLog } from '../src/server/services/activity-log';
import { ProwlarrGrabError, ProwlarrService } from '../src/server/services/prowlarr-service';
import { addTorrent } from '../src/server/services/qui-service';
import { UpstreamPaused, UpstreamPolicy } from '../src/server/services/upstream-policy';
import { SearchCacheStore } from '../src/server/storage/search-cache-store';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

async function appFixture(
  onProwlarr: (url: URL, init?: RequestInit) => Promise<Response> | Response,
  envOverrides: Record<string, string | undefined> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'match-grab-'));
  const origin = 'http://localhost:5178';
  const native = globalThis.fetch;
  const prowlarrRequests: Array<{
    method: string;
    url: string;
    body: unknown;
    apiKey: string | null;
  }> = [];

  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const rawUrl = String(input);
    if (URL.canParse(rawUrl) && new URL(rawUrl).hostname === 'prowlarr-grab.test') {
      const url = new URL(rawUrl);
      const headers = new Headers(init?.headers);
      let parsedBody: unknown;
      if (typeof init?.body === 'string') {
        try {
          parsedBody = JSON.parse(init.body);
        } catch {
          parsedBody = init.body;
        }
      }
      prowlarrRequests.push({
        method: init?.method ?? 'GET',
        url: url.pathname + url.search,
        body: parsedBody,
        apiKey: headers.get('X-Api-Key'),
      });
      return onProwlarr(url, init);
    }
    return native(input, init);
  });

  const server = createApp(
    {
      APP_ORIGIN: origin,
      PROWLARR_BASE_URL: 'http://prowlarr-grab.test',
      PROWLARR_API_KEY: 'prowlarr-secret-key',
      ...envOverrides,
    },
    dir,
    dir,
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.drain();
    spy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  const setup = await native(base + '/api/auth/setup', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'a sufficiently long password' }),
  });
  expect(setup.status).toBe(200);
  const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
  const csrf = (await setup.json()).csrf as string;

  const authHeaders = (overrides: Record<string, string> = {}) => ({
    Origin: origin,
    Cookie: cookie,
    'X-CSRF-Token': csrf,
    'Content-Type': 'application/json',
    ...overrides,
  });

  const enableGrabMode = async (enabled = true) => {
    const res = await native(base + '/api/match/preferences', {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ values: { [grabModeKey]: JSON.stringify(enabled) } }),
    });
    expect(res.status).toBe(200);
  };

  return {
    base,
    native,
    origin,
    cookie,
    csrf,
    authHeaders,
    enableGrabMode,
    prowlarrRequests,
  };
}

describe('grabMode preference contract', () => {
  it('defaults to false and validates strict booleans', () => {
    expect(grabModeDefault).toBe('false');
    expect(grabModeEnabled({})).toBe(false);
    expect(grabModeEnabled({ [grabModeKey]: 'false' })).toBe(false);
    expect(grabModeEnabled({ [grabModeKey]: 'true' })).toBe(true);

    expect(validPreference(grabModeKey, 'true')).toBe(true);
    expect(validPreference(grabModeKey, 'false')).toBe(true);
    expect(validPreference(grabModeKey, '"true"')).toBe(false);
    expect(validPreference(grabModeKey, '1')).toBe(false);
    expect(validPreference(grabModeKey, 'invalid')).toBe(false);
  });
});

describe('ProwlarrService.grabRelease', () => {
  function makeService(baseUrl?: string, apiKey?: string) {
    const dir = mkdtempSync(join(tmpdir(), 'match-prowlarr-svc-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    return new ProwlarrService({
      baseUrl,
      apiKey,
      upstream: new UpstreamPolicy(),
      cacheStore: new SearchCacheStore(dir),
      logger: new ActivityLog(),
    });
  }

  it('posts { guid, indexerId } to Prowlarr /api/v1/search and resolves hashed search guids', async () => {
    const calls: Array<{ url: string; method: string; body: unknown; apiKey: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        apiKey: headers.get('X-Api-Key'),
      });
      return Response.json({ guid: 'raw', indexerId: 7 });
    });

    const service = makeService('http://prowlarr.local/', 'secret');
    const rawGuid = 'https://tracker.test/download?passkey=TOP_SECRET';
    service.rememberGrabGuids([
      { protocol: 'torrent', guid: rawGuid, indexerId: 7, title: 'Show.S01', size: 100 },
    ]);

    // Direct guid fallback when not in map
    await expect(service.grabRelease('direct-guid', 3)).resolves.toEqual({ ok: true });
    expect(calls[0]).toEqual({
      url: 'http://prowlarr.local/api/v1/search',
      method: 'POST',
      body: { guid: 'direct-guid', indexerId: 3 },
      apiKey: 'secret',
    });

    // Resolved hashed guid when remembered from search
    const { hashResultGuid } = await import('../src/server/lib/prowlarr-results');
    const hashed = hashResultGuid({ guid: rawGuid });
    await expect(service.grabRelease(hashed, 7)).resolves.toEqual({ ok: true });
    expect(calls[1]?.body).toEqual({ guid: rawGuid, indexerId: 7 });
  });

  it('throws appropriate errors for missing config, 429, auth errors, HTTP errors, and network failures', async () => {
    const unconfigured = makeService(undefined, undefined);
    await expect(unconfigured.grabRelease('g', 1)).rejects.toMatchObject({
      name: 'ProwlarrGrabError',
      status: 503,
    });

    const service = makeService('http://prowlarr.local', 'secret');
    await expect(service.grabRelease('   ', 1)).rejects.toThrow(ProwlarrGrabError);
    await expect(service.grabRelease('g', 0)).rejects.toThrow(ProwlarrGrabError);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 401 }));
    await expect(service.grabRelease('g', 1)).rejects.toMatchObject({ status: 502 });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 500 }));
    await expect(service.grabRelease('g', 1)).rejects.toMatchObject({ status: 502 });

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(service.grabRelease('g', 1)).rejects.toMatchObject({ status: 502 });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('', { status: 429, headers: { 'Retry-After': '30' } }),
    );
    await expect(service.grabRelease('g', 1)).rejects.toBeInstanceOf(UpstreamPaused);
  });
});

describe('POST /api/grab route', () => {
  it('enforces session, CSRF, same-origin, method, and disabled-by-default preference', async () => {
    const f = await appFixture(() => Response.json({ ok: true }));

    // Unauthenticated
    const unauth = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: { Origin: f.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ guid: 'g', indexerId: 1 }),
    });
    expect(unauth.status).toBe(401);

    // Missing CSRF
    const noCsrf = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: { Origin: f.origin, Cookie: f.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ guid: 'g', indexerId: 1 }),
    });
    expect(noCsrf.status).toBe(403);

    // Foreign origin
    const foreign = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders({ Origin: 'https://evil.example' }),
      body: JSON.stringify({ guid: 'g', indexerId: 1 }),
    });
    expect(foreign.status).toBe(403);

    // Disabled by default -> 403
    const disabled = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({ guid: 'g', indexerId: 1 }),
    });
    expect(disabled.status).toBe(403);
    expect((await disabled.json()).error).toMatch(/disabled/i);
    expect(f.prowlarrRequests).toHaveLength(0);

    // Wrong HTTP method -> 405
    await f.enableGrabMode(true);
    const wrongMethod = await f.native(f.base + '/api/grab', {
      method: 'GET',
      headers: { Cookie: f.cookie },
    });
    expect(wrongMethod.status).toBe(405);
  });

  it('validates guid and indexerId payloads', async () => {
    const f = await appFixture(() => Response.json({ ok: true }));
    await f.enableGrabMode(true);

    for (const body of [
      {},
      { guid: '', indexerId: 1 },
      { guid: '   ', indexerId: 1 },
      { guid: 123, indexerId: 1 },
      { guid: 'valid', indexerId: 0 },
      { guid: 'valid', indexerId: -5 },
      { guid: 'valid', indexerId: 1.5 },
      { guid: 'valid', indexerId: '1' },
      { guid: 'valid', indexerId: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const res = await f.native(f.base + '/api/grab', {
        method: 'POST',
        headers: f.authHeaders(),
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }

    const badJson = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders(),
      body: '{',
    });
    expect(badJson.status).toBe(400);
    expect(f.prowlarrRequests).toHaveLength(0);
  });

  it('grabs a searched release via Prowlarr without exposing passkeys and logs to activity-log', async () => {
    const secretGuid = 'https://tracker.test/download?passkey=NEVER_EXPOSE_PASSKEY';
    const f = await appFixture((url) => {
      if (url.pathname === '/api/v1/search' && !url.search) {
        return Response.json({ guid: secretGuid, indexerId: 4 });
      }
      return Response.json([
        {
          protocol: 'torrent',
          guid: secretGuid,
          indexerId: 4,
          indexer: 'Alpha',
          title: 'Show.S01.1080p.WEB-DL.x264-GRP',
          size: 2_000_000_000,
        },
      ]);
    });
    await f.enableGrabMode(true);

    const searchRes = await f.native(f.base + '/api/match/search?q=Show', {
      headers: { Cookie: f.cookie },
    });
    expect(searchRes.status).toBe(200);
    const searchData = await searchRes.json();
    expect(JSON.stringify(searchData)).not.toContain('NEVER_EXPOSE_PASSKEY');
    const row = searchData.results[0] as { guid: string; indexerId: number; title: string };
    expect(row.guid).toMatch(/^[a-f0-9]{64}$/);
    expect(row.indexerId).toBe(4);

    const grabRes = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({ guid: row.guid, indexerId: row.indexerId, title: row.title }),
    });
    expect(grabRes.status).toBe(200);
    expect(await grabRes.json()).toEqual({ ok: true });

    const postCall = f.prowlarrRequests.find((r) => r.method === 'POST');
    expect(postCall).toEqual({
      method: 'POST',
      url: '/api/v1/search',
      body: { guid: secretGuid, indexerId: 4 },
      apiKey: 'prowlarr-secret-key',
    });

    const logsRes = await f.native(f.base + '/api/match/logs', {
      headers: { Cookie: f.cookie },
    });
    const logsData = await logsRes.json();
    expect(JSON.stringify(logsData)).not.toContain('NEVER_EXPOSE_PASSKEY');
    expect(
      logsData.logs.some(
        (entry: { level: string; message: string }) =>
          entry.level === 'info' &&
          entry.message.includes('Grabbed') &&
          entry.message.includes('4'),
      ),
    ).toBe(true);
  });

  it('handles Prowlarr HTTP errors and logs failure', async () => {
    const f = await appFixture(() => new Response('', { status: 500 }));
    await f.enableGrabMode(true);

    const failed = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({ guid: 'g1', indexerId: 2, title: 'Show.S01' }),
    });
    expect(failed.status).toBe(502);

    const logsRes = await f.native(f.base + '/api/match/logs', {
      headers: { Cookie: f.cookie },
    });
    const logsData = await logsRes.json();
    expect(
      logsData.logs.some(
        (entry: { level: string; message: string }) =>
          entry.level === 'error' && entry.message.includes('Grab failed'),
      ),
    ).toBe(true);
  });

  it('propagates Prowlarr 429 rate-limit pause with Retry-After', async () => {
    const f = await appFixture(
      () => new Response('', { status: 429, headers: { 'Retry-After': '45' } }),
    );
    await f.enableGrabMode(true);
    const paused = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({ guid: 'g1', indexerId: 2 }),
    });
    expect(paused.status).toBe(429);
    expect(Number(paused.headers.get('Retry-After'))).toBeGreaterThan(1);
  });

  it('returns 503 when Prowlarr is not configured', async () => {
    const f = await appFixture(() => Response.json({}), {
      PROWLARR_BASE_URL: undefined,
      PROWLARR_API_KEY: undefined,
    });
    await f.enableGrabMode(true);
    const unconfigured = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({ guid: 'g1', indexerId: 2 }),
    });
    expect(unconfigured.status).toBe(503);
  });
});

describe('grabTarget preference contract', () => {
  it('defaults to prowlarr and strictly validates prowlarr and qui targets', () => {
    expect(defaultGrabTarget).toEqual({ kind: 'prowlarr' });
    expect(grabTargetPreference({})).toEqual({ kind: 'prowlarr' });
    expect(
      grabTargetPreference({
        [grabTargetKey]: JSON.stringify({ kind: 'qui', connectionId: 'q1', instanceId: 2 }),
      }),
    ).toEqual({ kind: 'qui', connectionId: 'q1', instanceId: 2 });

    expect(validPreference(grabTargetKey, JSON.stringify({ kind: 'prowlarr' }))).toBe(true);
    expect(
      validPreference(
        grabTargetKey,
        JSON.stringify({ kind: 'qui', connectionId: 'q1', instanceId: 2 }),
      ),
    ).toBe(true);
    expect(validPreference(grabTargetKey, JSON.stringify({ kind: 'other' }))).toBe(false);
    expect(
      validPreference(
        grabTargetKey,
        JSON.stringify({ kind: 'qui', connectionId: '', instanceId: 1 }),
      ),
    ).toBe(false);
    expect(
      validPreference(
        grabTargetKey,
        JSON.stringify({ kind: 'qui', connectionId: 'q1', instanceId: 0 }),
      ),
    ).toBe(false);
    expect(validPreference(grabTargetKey, JSON.stringify({ kind: 'prowlarr', extra: true }))).toBe(
      false,
    );
  });
});

describe('ProwlarrService.fetchTorrentPayload & qui addTorrent', () => {
  function makeService(baseUrl = 'http://prowlarr.local', apiKey = 'secret') {
    const dir = mkdtempSync(join(tmpdir(), 'match-prowlarr-dl-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    return new ProwlarrService({
      baseUrl,
      apiKey,
      upstream: new UpstreamPolicy(),
      cacheStore: new SearchCacheStore(dir),
      logger: new ActivityLog(),
    });
  }

  it('downloads torrent bytes safely across allowed redirects without leaking X-Api-Key cross-origin', async () => {
    const calls: Array<{ url: string; apiKey: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      const url = String(input);
      calls.push({ url, apiKey: headers.get('X-Api-Key') });
      if (url.startsWith('http://prowlarr.local/')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://cdn.tracker.test/dl/123.torrent' },
        });
      }
      return new Response(Buffer.from('d8:announce10:http://trke'), { status: 200 });
    });

    const service = makeService();
    const rawGuid = 'https://tracker.test/details?id=1&passkey=SECRET';
    service.rememberGrabGuids([
      {
        protocol: 'torrent',
        guid: rawGuid,
        downloadUrl: 'http://prowlarr.local/1/download?link=abc',
        indexerId: 3,
        title: 'Show.S01',
        size: 1000,
      },
    ]);

    const payload = await service.fetchTorrentPayload(
      hashResultGuid({ guid: rawGuid }),
      3,
      undefined,
      'Show.S01',
    );
    expect(payload.kind).toBe('torrent');
    if (payload.kind === 'torrent') {
      expect(Buffer.from(payload.data).toString()).toBe('d8:announce10:http://trke');
    }
    expect(calls).toEqual([
      { url: 'http://prowlarr.local/1/download?link=abc', apiKey: 'secret' },
      { url: 'https://cdn.tracker.test/dl/123.torrent', apiKey: null },
    ]);
  });

  it('blocks SSRF metadata redirects and supports magnet redirect or magnetUrl fallback', async () => {
    const service = makeService();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data' },
      }),
    );
    service.rememberGrabGuids([
      {
        protocol: 'torrent',
        guid: 'g-ssrf',
        downloadUrl: 'http://prowlarr.local/1/download',
        indexerId: 1,
      },
      {
        protocol: 'torrent',
        guid: 'g-magnet',
        magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
        indexerId: 2,
      },
      {
        protocol: 'torrent',
        guid: 'g-redir-magnet',
        downloadUrl: 'http://prowlarr.local/2/download',
        indexerId: 3,
      },
    ]);

    await expect(
      service.fetchTorrentPayload(hashResultGuid({ guid: 'g-ssrf' }), 1),
    ).rejects.toThrow(/Unsafe torrent download URL/);

    await expect(
      service.fetchTorrentPayload(hashResultGuid({ guid: 'g-magnet' }), 2),
    ).resolves.toEqual({
      kind: 'magnet',
      magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: 'magnet:?xt=urn:btih:fedcba9876543210fedcba9876543210fedcba98' },
      }),
    );
    await expect(
      service.fetchTorrentPayload(hashResultGuid({ guid: 'g-redir-magnet' }), 3),
    ).resolves.toEqual({
      kind: 'magnet',
      magnetUrl: 'magnet:?xt=urn:btih:fedcba9876543210fedcba9876543210fedcba98',
    });
  });

  it('addTorrent posts multipart torrent or magnet urls and surfaces 401/403 write-permission error', async () => {
    const received: Array<{ path: string; bodyText: string; contentType: string; apiKey: string }> =
      [];
    let nextStatus = 201;

    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      received.push({
        path: req.url || '/',
        bodyText: Buffer.concat(chunks).toString('utf8'),
        contentType: String(req.headers['content-type'] || ''),
        apiKey: String(req.headers['x-api-key'] || ''),
      });
      res.statusCode = nextStatus;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    cleanups.push(async () => new Promise<void>((resolve) => server.close(() => resolve())));

    const conn = { id: 'qui-1', name: 'Seedbox', baseUrl, apiKey: 'qui-secret-key' };

    await expect(
      addTorrent(conn, 4, {
        kind: 'torrent',
        data: Buffer.from('TORRENT_BYTES'),
        filename: 'Show.S01',
      }),
    ).resolves.toEqual({ ok: true });
    expect(received[0]?.path).toBe('/api/instances/4/torrents');
    expect(received[0]?.apiKey).toBe('qui-secret-key');
    expect(received[0]?.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(received[0]?.bodyText).toContain('name="torrent"; filename="Show.S01.torrent"');
    expect(received[0]?.bodyText).toContain('TORRENT_BYTES');

    nextStatus = 204;
    await expect(
      addTorrent(conn, 4, {
        kind: 'magnet',
        magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
      }),
    ).resolves.toEqual({ ok: true });
    expect(received[1]?.bodyText).toContain('name="urls"');
    expect(received[1]?.bodyText).toContain(
      'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    );

    nextStatus = 403;
    await expect(
      addTorrent(conn, 4, { kind: 'magnet', magnetUrl: 'magnet:?xt=urn:btih:abc' }),
    ).rejects.toMatchObject({
      name: 'QuiGrabError',
      status: 502,
      message: expect.stringMatching(/Torrents write permission/i),
    });
  });
});

describe('GET /api/grab/targets and POST /api/grab with qui target', () => {
  async function startMockQui(options?: {
    instances?: Array<{ id: number; name: string; enabled?: boolean }>;
    addStatus?: number;
  }) {
    const uploads: Array<{ url: string; apiKey: string; contentType: string; body: string }> = [];
    let addStatus = options?.addStatus ?? 200;
    const instances = options?.instances ?? [
      { id: 1, name: 'qBittorrent Main', enabled: true },
      { id: 2, name: 'Disabled Client', enabled: false },
    ];
    const server = createServer(async (req, res) => {
      if (req.url === '/api/instances' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(instances));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      uploads.push({
        url: req.url || '/',
        apiKey: String(req.headers['x-api-key'] || ''),
        contentType: String(req.headers['content-type'] || ''),
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.statusCode = addStatus;
      res.end(
        req.url === '/api/cross-seed/apply'
          ? JSON.stringify({ success: true, results: [{ instance_id: 1, status: 'added' }] })
          : undefined,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    cleanups.push(async () => new Promise<void>((resolve) => server.close(() => resolve())));
    return {
      baseUrl,
      uploads,
      setAddStatus(status: number) {
        addStatus = status;
      },
    };
  }

  it('requires authentication for GET /api/grab/targets, exposes Prowlarr + enabled qui instances without API keys', async () => {
    const qui = await startMockQui();
    const f = await appFixture(() => Response.json([]));

    const unauth = await f.native(f.base + '/api/grab/targets');
    expect(unauth.status).toBe(401);

    const saved = await f.native(f.base + '/api/match/integrations', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({
        action: 'save',
        kind: 'qui',
        name: 'Seedbox',
        baseUrl: qui.baseUrl,
        apiKey: 'QUI_SECRET_NEVER_EXPOSE',
        enabled: true,
      }),
    });
    expect(saved.status).toBe(200);
    const connectionId = (await saved.json()).connection.id as string;

    const res = await f.native(f.base + '/api/grab/targets', {
      headers: { Cookie: f.cookie },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('QUI_SECRET_NEVER_EXPOSE');
    expect(text).not.toContain('prowlarr-secret-key');
    const data = JSON.parse(text);
    expect(data.targets).toEqual([
      {
        kind: 'prowlarr',
        connectionId: null,
        connectionName: 'Prowlarr',
        instanceId: null,
        instanceName: 'Configured download client',
      },
      {
        kind: 'qui',
        connectionId,
        connectionName: 'Seedbox',
        instanceId: 1,
        instanceName: 'qBittorrent Main',
      },
    ]);
  });

  it('grabs torrent bytes and magnet links to qui, surfaces 403 write-permission errors, and rejects invalid targets', async () => {
    const qui = await startMockQui();
    const f = await appFixture((url) => {
      if (url.pathname === '/1/download') {
        return new Response(Buffer.from('TORRENT_DATA_BYTES'), { status: 200 });
      }
      return Response.json([
        {
          protocol: 'torrent',
          guid: 'https://tracker.test/dl?id=1&passkey=PASSKEY_SECRET',
          downloadUrl: 'http://prowlarr-grab.test/1/download?passkey=PASSKEY_SECRET',
          indexerId: 5,
          indexer: 'Alpha',
          title: 'Show.S01E01.1080p',
          size: 1_500_000_000,
        },
        {
          protocol: 'torrent',
          guid: 'https://tracker.test/dl?id=2&passkey=PASSKEY_SECRET',
          magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
          indexerId: 5,
          indexer: 'Alpha',
          title: 'Show.S01E02.1080p',
          size: 1_500_000_000,
        },
      ]);
    });
    await f.enableGrabMode(true);

    const saved = await f.native(f.base + '/api/match/integrations', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({
        action: 'save',
        kind: 'qui',
        name: 'Seedbox',
        baseUrl: qui.baseUrl,
        apiKey: 'qui-write-key',
        enabled: true,
      }),
    });
    const connectionId = (await saved.json()).connection.id as string;

    const searchData = await (
      await f.native(f.base + '/api/match/search?q=Show', { headers: { Cookie: f.cookie } })
    ).json();
    const [torrentRow, magnetRow] = searchData.results as Array<{
      guid: string;
      indexerId: number;
      title: string;
    }>;

    // 1. .torrent multipart upload
    const torrentGrab = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({
        guid: torrentRow!.guid,
        indexerId: torrentRow!.indexerId,
        title: torrentRow!.title,
        target: { kind: 'qui', connectionId, instanceId: 1 },
      }),
    });
    expect(torrentGrab.status).toBe(200);
    expect(qui.uploads[0]?.url).toBe('/api/instances/1/torrents');
    expect(qui.uploads[0]?.apiKey).toBe('qui-write-key');
    expect(qui.uploads[0]?.body).toContain('name="torrent"');
    expect(qui.uploads[0]?.body).toContain('TORRENT_DATA_BYTES');

    const crossSeed = (target: unknown) =>
      f.native(f.base + '/api/grab', {
        method: 'POST',
        headers: f.authHeaders(),
        body: JSON.stringify({
          guid: torrentRow!.guid,
          indexerId: torrentRow!.indexerId,
          title: torrentRow!.title,
          crossSeed: true,
          target,
        }),
      });
    expect((await crossSeed({ kind: 'prowlarr' })).status).toBe(400);
    const crossSeeded = await crossSeed({ kind: 'qui', connectionId, instanceId: 1 });
    expect(await crossSeeded.json()).toEqual({ ok: true, outcome: 'added' });
    const applied = qui.uploads.pop()!;
    expect(applied.url).toBe('/api/cross-seed/apply');
    expect(applied.apiKey).toBe('qui-write-key');
    expect(JSON.parse(applied.body)).toEqual({
      torrentData: Buffer.from('TORRENT_DATA_BYTES').toString('base64'),
      instanceIds: [1],
    });

    // 2. Magnet urls field fallback
    const magnetGrab = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({
        guid: magnetRow!.guid,
        indexerId: magnetRow!.indexerId,
        title: magnetRow!.title,
        target: { kind: 'qui', connectionId, instanceId: 1 },
      }),
    });
    expect(magnetGrab.status).toBe(200);
    expect(qui.uploads[1]?.body).toContain('name="urls"');
    expect(qui.uploads[1]?.body).toContain(
      'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    );

    // 3. qui responds 403 missing write scope -> clear error, never 401 session logout
    qui.setAddStatus(403);
    const forbidden = await f.native(f.base + '/api/grab', {
      method: 'POST',
      headers: f.authHeaders(),
      body: JSON.stringify({
        guid: magnetRow!.guid,
        indexerId: magnetRow!.indexerId,
        target: { kind: 'qui', connectionId, instanceId: 1 },
      }),
    });
    expect(forbidden.status).toBe(502);
    expect((await forbidden.json()).error).toMatch(/Torrents write permission/i);

    // 4. Invalid targets and unknown/disabled instances rejected with 400
    for (const badTarget of [
      { kind: 'unknown' },
      { kind: 'prowlarr', connectionId: 'x' },
      { kind: 'qui', connectionId: '', instanceId: 1 },
      { kind: 'qui', connectionId, instanceId: 0 },
      { kind: 'qui', connectionId, instanceId: 2 },
      { kind: 'qui', connectionId: 'nonexistent', instanceId: 1 },
    ]) {
      const bad = await f.native(f.base + '/api/grab', {
        method: 'POST',
        headers: f.authHeaders(),
        body: JSON.stringify({
          guid: torrentRow!.guid,
          indexerId: torrentRow!.indexerId,
          target: badTarget,
        }),
      });
      expect(bad.status).toBe(400);
    }

    // 5. Activity log has no secrets
    const logs = await (
      await f.native(f.base + '/api/match/logs', { headers: { Cookie: f.cookie } })
    ).text();
    expect(logs).not.toContain('PASSKEY_SECRET');
    expect(logs).not.toContain('qui-write-key');
    expect(logs).toContain('via qui (Seedbox · qBittorrent Main)');
  });
});
