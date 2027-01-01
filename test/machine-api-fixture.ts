import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import { API_SCOPES } from '../src/contracts/api-v1';
import { createApp } from '../src/server/http';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});
/** A running app with an owner, a fake Prowlarr and one API key holding every scope. */
export async function machineApiFixture(
  onSearch?: (signal?: AbortSignal | null) => Promise<Response | void>,
  resultIndexerIds = [1],
  extraEnv: Record<string, string> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'match-v1-'));
  const origin = 'http://127.0.0.1:5198';
  const native = globalThis.fetch;
  let upstreamCalls = 0;
  const searchUrls: URL[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (URL.canParse(String(url)) && new URL(String(url)).host === 'api-fixture.test') {
      if (String(url).includes('/indexer'))
        return Response.json([
          {
            id: 1,
            name: 'Fixture',
            enable: true,
            supportsSearch: true,
            protocol: 'torrent',
            indexerUrls: ['https://private-tracker.test'],
          },
        ]);
      upstreamCalls++;
      searchUrls.push(new URL(String(url)));
      const response = await onSearch?.(init?.signal);
      if (response) return response;
      return Response.json(
        resultIndexerIds.map((indexerId) => ({
          protocol: 'torrent',
          guid: 'https://tracker.test/download?passkey=NEVER_EXPOSE',
          downloadUrl: 'NEVER_EXPOSE',
          indexerId,
          indexer: `Fixture ${indexerId}`,
          infoHash: '0123456789abcdef0123456789abcdef01234567',
          title: 'Show.S01',
          size: 100,
          infoUrl: 'https://tracker.test/details.php?id=1&passkey=NEVER_EXPOSE',
        })),
      );
    }
    return native(url, init);
  });
  const app = createApp(
    {
      APP_ORIGIN: origin,
      PROWLARR_BASE_URL: 'http://api-fixture.test',
      PROWLARR_API_KEY: 'NEVER_EXPOSE',
      ...extraEnv,
    },
    dir,
    dir,
  );
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
  cleanups.push(async () => {
    await new Promise<void>((resolve) => app.close(() => resolve()));
    await app.drain();
    spy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });
  const setup = await native(base + '/api/auth/setup', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'fixture-password' }),
  });
  const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
  const csrf = (await setup.json()).csrf;
  const headers = {
    Origin: origin,
    Cookie: cookie,
    'X-CSRF-Token': csrf,
    'Content-Type': 'application/json',
  };
  const manage = (input: object, overrides = {}) =>
    native(base + '/api/auth/keys', {
      method: 'POST',
      headers: { ...headers, ...overrides },
      body: JSON.stringify(input),
    });
  const created = await manage({
    action: 'create',
    name: 'consumer',
    scopes: API_SCOPES,
    password: 'fixture-password',
  });
  expect(created.status).toBe(201);
  const { token, key } = await created.json();
  const request = (path: string, init: RequestInit = {}, credential: string = token) =>
    native(base + path, {
      ...init,
      headers: { Authorization: `Bearer ${credential}`, ...init.headers },
    });
  return {
    app,
    dir,
    native,
    base,
    request,
    manage,
    token,
    key,
    headers,
    upstreamCalls: () => upstreamCalls,
    searchUrls,
  };
}
