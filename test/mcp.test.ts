import { describe, expect, it, vi } from 'vitest';
import { Integrations } from '../src/server/services/integrations-service';
import { MCP_TOOLS } from '../src/server/services/mcp-tools';
import { machineApiFixture } from './machine-api-fixture';

type Fixture = Awaited<ReturnType<typeof machineApiFixture>>;
const MODERN = '2026-07-28';

function send(f: Fixture, body: unknown, headers: Record<string, string> = {}, token?: string) {
  return f.request(
    '/mcp',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
    token,
  );
}
const rpc = (method: string, params?: object, id: unknown = 1) => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
});
/** A request as the 2026-07-28 revision sends it. */
function modern(f: Fixture, method: string, params: object = {}, headers = {}) {
  const name = (params as { name?: string }).name;
  return send(
    f,
    rpc(method, {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    }),
    {
      'MCP-Protocol-Version': MODERN,
      'Mcp-Method': method,
      ...(name ? { 'Mcp-Name': name } : {}),
      ...headers,
    },
  );
}
const call = (f: Fixture, name: string, args?: object, token?: string) =>
  send(f, rpc('tools/call', { name, arguments: args }), {}, token);

describe('MCP endpoint', () => {
  it('needs a bearer key, refuses browsers and only takes POST', async () => {
    const f = await machineApiFixture();
    const anonymous = await f.native(f.base + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: f.headers.Cookie },
      body: JSON.stringify(rpc('tools/list')),
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toContain('Bearer');
    expect((await send(f, rpc('tools/list'), { Origin: 'https://foreign.test' })).status).toBe(403);
    const get = await f.request('/mcp');
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    expect((await f.request('/mcp/other', { method: 'POST' })).status).not.toBe(200);
  });

  it('is off when the API is off', async () => {
    const f = await machineApiFixture(undefined, [1], { API_V1_ENABLED: 'false' });
    expect((await send(f, rpc('tools/list'))).status).toBe(503);
  });

  it('serves clients that open with a handshake', async () => {
    const f = await machineApiFixture();
    const initialize = async (protocolVersion: string) =>
      (
        await (
          await send(
            f,
            rpc('initialize', {
              protocolVersion,
              capabilities: {},
              clientInfo: { name: 'test', version: '1' },
            }),
          )
        ).json()
      ).result;
    const opened = await initialize('2025-06-18');
    expect(opened.protocolVersion).toBe('2025-06-18');
    expect(opened.serverInfo.name).toBe('xseek-match');
    expect((await initialize('1999-01-01')).protocolVersion).toBe('2025-11-25');
    const ready = await send(f, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(ready.status).toBe(202);
    expect(await ready.text()).toBe('');
    expect((await (await send(f, rpc('ping'))).json()).result).toEqual({});
    const listed = await (
      await send(f, rpc('tools/list', undefined, 'list'), { 'MCP-Protocol-Version': '2025-06-18' })
    ).json();
    expect(listed.id).toBe('list');
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(
      MCP_TOOLS.map(({ name }) => name),
    );
    expect((await (await send(f, rpc('resources/list'))).json()).error.code).toBe(-32601);
  });

  it('serves clients that declare their version on each request', async () => {
    const f = await machineApiFixture();
    const discovered = (await (await modern(f, 'server/discover')).json()).result;
    expect(discovered.supportedVersions[0]).toBe(MODERN);
    expect(discovered.resultType).toBe('complete');
    const listed = (await (await modern(f, 'tools/list')).json()).result;
    expect(listed).toMatchObject({ resultType: 'complete', cacheScope: 'private' });
    expect(listed._meta['io.modelcontextprotocol/serverInfo'].name).toBe('xseek-match');
    const called = await (await modern(f, 'tools/call', { name: 'list_indexers' })).json();
    expect(called.result).toMatchObject({ resultType: 'complete', isError: false });
    const encoded = `=?base64?${Buffer.from('list_indexers').toString('base64')}?=`;
    expect(
      (await modern(f, 'tools/call', { name: 'list_indexers' }, { 'Mcp-Name': encoded })).status,
    ).toBe(200);
    expect((await modern(f, 'initialize')).status).toBe(404);
  });

  it('rejects requests whose headers and body disagree', async () => {
    const f = await machineApiFixture();
    const expectError = async (response: Response, code: number) => {
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe(code);
      return body;
    };
    await expectError(await modern(f, 'tools/list', {}, { 'Mcp-Method': 'tools/call' }), -32020);
    await expectError(
      await modern(f, 'tools/call', { name: 'list_indexers' }, { 'Mcp-Name': 'other' }),
      -32020,
    );
    await expectError(
      await modern(f, 'tools/list', {}, { 'MCP-Protocol-Version': '2025-11-25' }),
      -32020,
    );
    await expectError(await send(f, rpc('tools/list'), { 'MCP-Protocol-Version': MODERN }), -32602);
    const unsupported = await expectError(
      await send(f, rpc('tools/list'), { 'MCP-Protocol-Version': '1999-01-01' }),
      -32022,
    );
    expect(unsupported.error.data.supported).toContain(MODERN);
  });

  it('rejects malformed messages', async () => {
    const f = await machineApiFixture();
    for (const [body, status, code] of [
      ['{bad', 400, -32700],
      ['[]', 400, -32700],
      [{ jsonrpc: '2.0', id: 1 }, 400, -32600],
      [rpc('ping', undefined, null), 400, -32600],
      [{ ...rpc('ping'), params: [] }, 400, -32602],
      [rpc('tools/call', { name: 'constructor' }), 200, -32602],
      [rpc('tools/call', { name: 'list_indexers', arguments: [] }), 200, -32602],
    ] as const) {
      const response = await send(f, body);
      expect(response.status).toBe(status);
      expect((await response.json()).error.code).toBe(code);
    }
    expect((await send(f, rpc('ping', { pad: 'x'.repeat(20_000) }))).status).toBe(413);
  });

  it('searches in groups, trimmed for a model and free of credentials', async () => {
    const f = await machineApiFixture(undefined, [1, 2]);
    const { token } = await (
      await f.manage({
        action: 'create',
        name: 'search only',
        scopes: ['search:read'],
        password: 'fixture-password',
      })
    ).json();
    const { result } = await (await call(f, 'search_releases', { query: 'Show' }, token)).json();
    expect(result.isError).toBe(false);
    const found = JSON.parse(result.content[0].text);
    expect(found.groups[0]).toMatchObject({ title: 'Show.S01', indexerCount: 2 });
    expect(found.groups[0].releases[0]).toMatchObject({ indexerId: 1, size: 100 });
    expect(found.groups[0].releases[0]).not.toHaveProperty('id');
    expect(found.groups[0].releases[0]).not.toHaveProperty('title');
    expect(found.meta.totalReleases).toBe(2);
    expect(result.content[0].text).not.toContain('NEVER_EXPOSE');
  });

  it('offers only the tools a key has scopes for and enforces it on calls', async () => {
    const f = await machineApiFixture();
    const { token } = await (
      await f.manage({
        action: 'create',
        name: 'titles only',
        scopes: ['titles:read'],
        password: 'fixture-password',
      })
    ).json();
    const listed = await (await send(f, rpc('tools/list'), {}, token)).json();
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'lookup_title',
    ]);
    const { result } = await (await call(f, 'search_releases', { query: 'Show' }, token)).json();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Requires search:read');
    expect(f.upstreamCalls()).toBe(0);
  });

  it('marks the tools that add torrents and gives their callers release IDs', async () => {
    const f = await machineApiFixture();
    const { tools } = (await (await send(f, rpc('tools/list'))).json()).result;
    const writing = tools.filter(
      (tool: { annotations: { readOnlyHint: boolean } }) => !tool.annotations.readOnlyHint,
    );
    expect(writing.map((tool: { name: string }) => tool.name)).toEqual([
      'cross_seed_release',
      'grab_release',
    ]);
    const opened = (await (await send(f, rpc('initialize'))).json()).result;
    expect(opened.instructions).toContain('grab_release');
    const searched = await (await call(f, 'search_releases', { query: 'Show' })).json();
    const release = JSON.parse(searched.result.content[0].text).groups[0].releases[0];
    const grabbed = await (
      await call(f, 'grab_release', { id: release.id, indexerId: release.indexerId })
    ).json();
    expect(grabbed.result.isError).toBe(true);
    expect(grabbed.result.content[0].text).toContain('grab_disabled');
  });

  it('returns failures a model can act on', async () => {
    const f = await machineApiFixture();
    const text = async (name: string, args?: object) => {
      const { result } = await (await call(f, name, args)).json();
      expect(result.isError).toBe(true);
      return result.content[0].text as string;
    };
    expect(await text('search_releases', { query: 'x' })).toContain('2–200 characters');
    expect(await text('get_tracker_accounts')).toContain('Yata is not connected');
    vi.spyOn(Integrations.prototype, 'execute').mockRejectedValue(new Error('PRIVATE_DETAIL'));
    expect(await text('lookup_title', { query: 'Show', mediaType: 'tv' })).not.toContain('PRIVATE');
  });

  it('shares request and live search budgets with API v1', async () => {
    const f = await machineApiFixture();
    for (let index = 0; index < 5; index++)
      await f.request('/api/v1/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: `Show ${index}` }),
      });
    const sixth = await (await call(f, 'search_releases', { query: 'Show six' })).json();
    expect(sixth.result.content[0].text).toMatch(/rate_limited.*Retry in \d+ seconds/);
    expect(f.upstreamCalls()).toBe(5);
    for (let index = 0; index < 24; index++) await f.request('/api/v1/me');
    const list = await send(f, rpc('tools/list'));
    expect(list.status).toBe(429);
    expect(list.headers.get('retry-after')).toBeTruthy();
    const tool = await (await call(f, 'list_indexers')).json();
    expect(tool.result.content[0].text).toContain('Request budget exceeded');
  });

  it('stops the search when the client disconnects', async () => {
    let upstream: AbortSignal | null | undefined;
    const f = await machineApiFixture(async (signal) => {
      upstream = signal;
      await new Promise((_, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason)),
      );
    });
    const controller = new AbortController();
    const pending = f
      .request('/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          rpc('tools/call', { name: 'search_releases', arguments: { query: 'Show' } }),
        ),
        signal: controller.signal,
      })
      .catch(() => undefined);
    await vi.waitFor(() => expect(upstream).toBeDefined());
    controller.abort();
    await pending;
    await vi.waitFor(() => expect(upstream?.aborted).toBe(true));
  });
});
