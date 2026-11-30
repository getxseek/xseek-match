import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  grabModeDefault,
  grabModeEnabled,
  grabModeKey,
  validPreference,
} from '../src/contracts/preferences';
import { createApp } from '../src/server/http';
import { ActivityLog } from '../src/server/services/activity-log';
import { ProwlarrGrabError, ProwlarrService } from '../src/server/services/prowlarr-service';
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
