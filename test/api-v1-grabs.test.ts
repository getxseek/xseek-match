import { describe, expect, it, vi } from 'vitest';
import { API_LIMITS } from '../src/contracts/api-v1';
import { grabModeKey, grabTargetKey } from '../src/contracts/preferences';
import { Integrations } from '../src/server/services/integrations-service';
import { ProwlarrGrabError, ProwlarrService } from '../src/server/services/prowlarr-service';
import { QuiGrabError, type QuiPresence } from '../src/server/services/qui-service';
import { machineApiFixture } from './machine-api-fixture';

type Fixture = Awaited<ReturnType<typeof machineApiFixture>>;
const BOX = 'qui:box:3';

const post = (f: Fixture, path: string, body: object, token?: string) =>
  f.request(
    `/api/v1${path}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    token,
  );
async function prefer(f: Fixture, values: Record<string, unknown>) {
  const response = await f.native(f.base + '/api/match/preferences', {
    method: 'PUT',
    headers: f.headers,
    body: JSON.stringify({
      values: Object.fromEntries(
        Object.entries(values).map(([key, value]) => [key, JSON.stringify(value)]),
      ),
    }),
  });
  expect(response.status).toBe(200);
}
async function firstRelease(f: Fixture): Promise<{ id: string; indexerId: number }> {
  const { data } = await (await post(f, '/search', { query: 'Show' })).json();
  return { id: data.results[0].id, indexerId: data.results[0].indexerId };
}
const expectFailure = async (response: Response, status: number, code: string) => {
  const body = await response.json();
  expect([response.status, body.error.code]).toEqual([status, code]);
  return body.error.message as string;
};
function connectQui() {
  vi.spyOn(Integrations.prototype, 'list').mockReturnValue([
    { id: 'box', kind: 'qui', enabled: true },
  ] as ReturnType<Integrations['list']>);
  vi.spyOn(Integrations.prototype, 'resolveQuiTarget').mockResolvedValue({
    connection: { name: 'Home' },
    instanceName: 'Box',
  } as Awaited<ReturnType<Integrations['resolveQuiTarget']>>);
  vi.spyOn(ProwlarrService.prototype, 'fetchTorrentPayload').mockResolvedValue({
    kind: 'torrent',
    data: new Uint8Array([1]),
  });
}

describe('API v1 grabs', () => {
  it('needs the grab scope and Grab mode', async () => {
    const f = await machineApiFixture();
    const release = await firstRelease(f);
    const grabRelease = vi.spyOn(ProwlarrService.prototype, 'grabRelease');
    const { token } = await (
      await f.manage({
        action: 'create',
        name: 'reader',
        scopes: ['search:read', 'torrents:read'],
        password: 'fixture-password',
      })
    ).json();
    await prefer(f, { [grabModeKey]: true });
    for (const path of ['/grabs', '/cross-seeds'])
      await expectFailure(
        await post(f, path, { ...release, target: BOX }, token),
        403,
        'insufficient_scope',
      );
    await prefer(f, { [grabModeKey]: false });
    await expectFailure(await post(f, '/grabs', release), 403, 'grab_disabled');
    await expectFailure(
      await post(f, '/cross-seeds', { ...release, target: BOX }),
      403,
      'grab_disabled',
    );
    expect(grabRelease).not.toHaveBeenCalled();
  });

  it('grabs a searched release through Prowlarr without exposing its address', async () => {
    const f = await machineApiFixture();
    await prefer(f, { [grabModeKey]: true });
    const release = await firstRelease(f);
    const response = await post(f, '/grabs', release);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual({ status: 'sent', target: 'prowlarr' });
    expect(f.upstreamCalls()).toBe(2);
  });

  it("uses the owner's default target unless told otherwise", async () => {
    const f = await machineApiFixture();
    connectQui();
    const grabToQui = vi.spyOn(Integrations.prototype, 'grabToQui').mockResolvedValue({ ok: true });
    await prefer(f, {
      [grabModeKey]: true,
      [grabTargetKey]: { kind: 'qui', connectionId: 'box', instanceId: 3 },
    });
    const release = await firstRelease(f);
    expect((await (await post(f, '/grabs', release)).json()).data.target).toBe(BOX);
    expect(grabToQui).toHaveBeenCalledWith({ name: 'Home' }, 3, expect.anything());
    const chosen = await (await post(f, '/grabs', { ...release, target: 'prowlarr' })).json();
    expect(chosen.data.target).toBe('prowlarr');
    expect(grabToQui).toHaveBeenCalledTimes(1);
  });

  it('only takes releases a search returned', async () => {
    const f = await machineApiFixture();
    await prefer(f, { [grabModeKey]: true });
    const release = await firstRelease(f);
    for (const invalid of [
      { ...release, id: 'magnet:?xt=urn:btih:1' },
      { ...release, indexerId: 0 },
      { ...release, target: 'qui:box' },
      { ...release, url: 'https://example.test' },
    ])
      await expectFailure(await post(f, '/grabs', invalid), 400, 'invalid_request');
    await expectFailure(
      await post(f, '/grabs', { ...release, id: '0'.repeat(64) }),
      409,
      'release_expired',
    );
    expect(f.upstreamCalls()).toBe(1);
    const again = await (await post(f, '/search', { query: 'Show', refresh: true })).json();
    expect(again.meta.cached).toBe(false);
    expect(f.upstreamCalls()).toBe(2);
  });

  it('says when a grab may have gone through', async () => {
    const f = await machineApiFixture();
    await prefer(f, { [grabModeKey]: true });
    const release = await firstRelease(f);
    const grab = vi
      .spyOn(ProwlarrService.prototype, 'grabRelease')
      .mockRejectedValueOnce(new ProwlarrGrabError(504, 'Timed out.', true));
    const message = await expectFailure(await post(f, '/grabs', release), 504, 'grab_uncertain');
    expect(message).toContain('check the client before retrying');
    grab.mockRejectedValueOnce(new Error('PRIVATE_DETAIL'));
    const generic = await expectFailure(await post(f, '/grabs', release), 502, 'upstream_failed');
    expect(generic).not.toContain('PRIVATE');
  });

  it('limits grabs per key', async () => {
    const f = await machineApiFixture();
    await prefer(f, { [grabModeKey]: true });
    const release = await firstRelease(f);
    for (let index = 0; index < API_LIMITS.grabsPerMinute; index++)
      expect((await post(f, '/grabs', release)).status).toBe(200);
    const refused = await post(f, '/grabs', release);
    expect(refused.headers.get('retry-after')).toBeTruthy();
    await expectFailure(refused, 429, 'rate_limited');
  });

  it('lists targets with IDs the other operations take', async () => {
    const f = await machineApiFixture();
    vi.spyOn(Integrations.prototype, 'grabTargets').mockResolvedValue({
      targets: [
        {
          kind: 'qui',
          connectionId: 'box',
          connectionName: 'Home',
          instanceId: 3,
          instanceName: 'Box',
        },
      ],
      failed: [{ connectionId: 'other', connectionName: 'Away' }],
    });
    const { data, meta } = await (await f.request('/api/v1/grabs/targets')).json();
    expect(data).toMatchObject({ enabled: false, defaultTarget: 'prowlarr' });
    expect(data.targets.map((target: { id: string }) => target.id)).toEqual(['prowlarr', BOX]);
    expect(data.targets[1]).toMatchObject({ kind: 'qui', connection: 'Home', client: 'Box' });
    expect(meta.warnings[0].code).toBe('targets_partial');
  });
});

describe('API v1 cross-seeds', () => {
  const present = (resultKey: string, overrides: Partial<QuiPresence> = {}): QuiPresence => ({
    resultKey,
    evidence: 'release',
    hash: 'f'.repeat(40),
    connectionId: 'box',
    instanceId: 3,
    connection: 'PRIVATE_SOURCE',
    client: 'Box',
    state: 'seeding',
    url: 'http://PRIVATE_HOST',
    ...overrides,
  });

  it('finds releases a client has from another tracker', async () => {
    const f = await machineApiFixture(undefined, [1, 2, 3, 4, 5]);
    await expectFailure(
      await post(f, '/cross-seeds/search', { query: 'Show' }),
      503,
      'dependency_unavailable',
    );
    expect(f.upstreamCalls()).toBe(0);
    connectQui();
    const find = vi.spyOn(Integrations.prototype, 'findInQui').mockResolvedValue({
      ok: true,
      configured: true,
      failed: 1,
      truncated: false,
      matches: [
        // Two copies in one client are one place to cross-seed.
        present('0', { state: 'paused' }),
        present('0'),
        // From this tracker already, by page or by hash.
        present('1'),
        present('1', { evidence: 'entry' }),
        present('2', { hash: '0123456789abcdef0123456789abcdef01234567' }),
        // Not finished yet.
        present('3', { state: 'downloading' }),
      ],
    });
    const { data, meta } = await (await post(f, '/cross-seeds/search', { query: 'Show' })).json();
    expect(data.crossSeeds).toHaveLength(1);
    expect(data.crossSeeds[0]).toMatchObject({
      title: 'Show.S01',
      indexerId: 1,
      clients: [{ target: BOX, client: 'Box', state: 'seeding' }],
    });
    expect(meta).toMatchObject({
      totalCrossSeeds: 1,
      alreadyPresent: 2,
      totalReleases: 5,
      truncated: false,
    });
    expect(meta.warnings.at(-1).code).toBe('presence_partial');
    expect(find.mock.calls[0]![1]).toBe('Show');
    expect(JSON.stringify({ data, meta })).not.toMatch(/PRIVATE_|NEVER_EXPOSE/);
  });

  it('needs both read scopes to search', async () => {
    const f = await machineApiFixture();
    const { token } = await (
      await f.manage({
        action: 'create',
        name: 'search only',
        scopes: ['search:read'],
        password: 'fixture-password',
      })
    ).json();
    const message = await expectFailure(
      await post(f, '/cross-seeds/search', { query: 'Show' }, token),
      403,
      'insufficient_scope',
    );
    expect(message).toContain('search:read and torrents:read');
  });

  it('adds a cross-seed and passes on what qui said', async () => {
    const f = await machineApiFixture();
    connectQui();
    await prefer(f, { [grabModeKey]: true });
    const release = await firstRelease(f);
    const apply = vi.spyOn(Integrations.prototype, 'crossSeedToQui').mockResolvedValue('exists');
    const grab = vi.spyOn(Integrations.prototype, 'grabToQui');
    const added = await (await post(f, '/cross-seeds', { ...release, target: BOX })).json();
    expect(added.data).toEqual({ status: 'exists', target: BOX });
    apply.mockRejectedValueOnce(new QuiGrabError(409, 'The files do not match.'));
    const message = await expectFailure(
      await post(f, '/cross-seeds', { ...release, target: BOX }),
      409,
      'cross_seed_rejected',
    );
    expect(message).toBe('The files do not match.');
    for (const target of [undefined, 'prowlarr'])
      await expectFailure(
        await post(f, '/cross-seeds', { ...release, target }),
        400,
        'invalid_request',
      );
    expect(grab).not.toHaveBeenCalled();
  });
});
