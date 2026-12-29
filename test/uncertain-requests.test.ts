import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { ProwlarrService } from '../src/server/services/prowlarr-service';
import { addTorrent } from '../src/server/services/qui-service';

let server: Server | undefined;
afterEach(() => server?.close());

async function dropsConnections(): Promise<string> {
  server = createServer((req) => {
    req.resume().on('end', () => req.socket.destroy());
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function prowlarr(baseUrl: string, fetcher?: () => Promise<Response>) {
  return new ProwlarrService({
    baseUrl,
    apiKey: 'key',
    logger: { log() {} } as never,
    ...(fetcher ? { upstream: { fetch: fetcher } as never } : {}),
    cacheStore: {
      readIndexers: async () => ({
        at: Date.now(),
        trackers: [{ id: 1, name: 'Tracker', available: true, categories: [] }],
      }),
      writeIndexers: async () => {},
      writeGeneration: async () => {},
    } as never,
  });
}
const qui = (baseUrl: string) =>
  addTorrent({ id: 'q', name: 'qui', baseUrl, apiKey: 'key' } as never, 1, {
    kind: 'magnet',
    magnetUrl: 'magnet:?xt=urn:btih:' + 'a'.repeat(40),
  });

it('a connection dropped after the request leaves the grab uncertain', async () => {
  const url = await dropsConnections();
  await expect(qui(url)).rejects.toMatchObject({ uncertain: true });
  await expect(prowlarr(url).grabRelease('guid', 1)).rejects.toMatchObject({ uncertain: true });
});

it('a refused connection is a plain failure', async () => {
  const url = await dropsConnections();
  await new Promise((resolve) => server!.close(resolve));
  await expect(qui(url)).rejects.toMatchObject({ uncertain: false });
  await expect(prowlarr(url).grabRelease('guid', 1)).rejects.toMatchObject({ uncertain: false });
});

it('a forced indexer sync reaches Prowlarr once while a cached read is running', async () => {
  let calls = 0;
  const service = prowlarr('http://prowlarr', async () => {
    calls++;
    return Response.json([]);
  });
  const cached = service.getIndexers();
  const forced = [service.getIndexers(true), service.getIndexers(true)];
  expect(await cached).toHaveLength(1);
  expect(await Promise.all(forced)).toEqual([[], []]);
  expect(calls).toBe(1);
});
