import { it, expect } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Integrations } from '../src/server/services/integrations-service';
import { probeConnection } from '../src/server/services/connection-client';
import {
  joinAccounts,
  parseYataHistory,
  parseYataSummary,
  parseYataTargets,
} from '../src/server/services/yata-service';
import {
  accountProblem,
  grabImpact,
  grabMark,
  goalNote,
  grabScore,
  refreshedAgo,
  seedGoal,
  suggestedGrab,
  trackerHost,
  type TrackerAccount,
} from '../src/tracker-accounts';

const GIB = 1024 ** 3;
const token = `yata_${'e'.repeat(40)}`;

const summary = {
  version: 'Beta-20260921',
  totals: { trackers: 3 },
  trackers: [
    {
      id: '71bf71f14e7e02c3',
      name: 'TrackerAlpha',
      abbr: 'TA',
      url: 'https://www.Alpha-Tracker.example/',
      enabled: true,
      status: 'ok',
      group: 'Iron Fleet',
      ratio: 2,
      uploaded_gib: 1024,
      downloaded_gib: 512,
      buffer_gib: 512,
      seeding: 421,
      seed_size_gib: 900,
      updated_at: 1783958100,
      api_key: 'never-copied',
    },
    {
      id: 'aa',
      name: 'TrackerBeta',
      url: 'https://beta-tracker.example',
      status: 'error',
      error_kind: 'http_401',
      updated_at: 0,
    },
    { id: 'bb', name: 'Not in Prowlarr', url: 'https://elsewhere.example', status: 'ok' },
    { id: 'cc', name: 'Disabled', url: 'https://disabled.example', enabled: false },
    { id: 'dd', name: 'No url' },
  ],
};

const highlights = {
  targets: [
    { tracker_id: '71bf71f14e7e02c3', met: 4, total: 6, remaining: 2 },
    { tracker_id: 'broken', met: 'x' },
  ],
};

const indexers = [
  { id: 1, origin: 'https://alpha-tracker.example' },
  { id: 2, origin: 'https://beta-tracker.example' },
  { id: 3, origin: null },
];

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`),
    ),
  );
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

function account(overrides: Partial<TrackerAccount> = {}): TrackerAccount {
  return {
    indexerId: 1,
    connection: 'Yata',
    name: 'Tracker',
    status: 'ok',
    ratio: 1.5,
    uploadedGib: 150,
    downloadedGib: 100,
    bufferGib: 50,
    updatedAt: 1,
    ...overrides,
  };
}

it('parses Yata trackers defensively and joins them to indexers by hostname', () => {
  const trackers = parseYataSummary(summary);
  expect(trackers.map((row) => row.name)).toEqual([
    'TrackerAlpha',
    'TrackerBeta',
    'Not in Prowlarr',
  ]);
  expect(JSON.stringify(trackers)).not.toContain('never-copied');
  expect(trackers[0]).toMatchObject({
    host: 'alpha-tracker.example',
    ratio: 2,
    seeding: 421,
    seedSizeGib: 900,
  });
  expect(trackers[1]).toMatchObject({ status: 'error', errorKind: 'http_401' });
  expect(() => parseYataSummary({})).toThrow();

  const targets = parseYataTargets(highlights);
  expect([...targets.keys()]).toEqual(['71bf71f14e7e02c3']);

  const joined = joinAccounts(
    'Yata',
    trackers,
    targets,
    new Map([['71bf71f14e7e02c3', { uploadGibPerDay: 5 }]]),
    indexers,
  );
  expect(joined.accounts.map((row) => [row.indexerId, row.name])).toEqual([
    [1, 'TrackerAlpha'],
    [2, 'TrackerBeta'],
  ]);
  expect(joined.accounts[0]!.target).toEqual({ met: 4, total: 6, remaining: 2 });
  expect(joined.accounts[0]!.uploadGibPerDay).toBe(5);
  expect(joined.accounts[1]!.uploadGibPerDay).toBeUndefined();
  expect(joined.unmatched).toEqual([{ connection: 'Yata', name: 'Not in Prowlarr' }]);
  expect(trackerHost('https://WWW.Example.org./path')).toBe('example.org');
});

it('reads accounts through a Yata connection with a bearer token and caches the summary', async () => {
  const seen: { path: string; auth?: string; agent?: string }[] = [];
  const yata = createServer((req, res) => {
    seen.push({
      path: req.url!,
      auth: req.headers.authorization,
      agent: req.headers['user-agent'],
    });
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end('{"error":"unauthorized"}');
      return;
    }
    if (req.url === '/api/summary') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(summary));
      return;
    }
    if (req.url?.startsWith('/api/history/series')) {
      res.writeHead(403).end('{"error":"token_lacks_access"}');
      return;
    }
    res.writeHead(404).end('{"error":"not_found"}');
  });
  const baseUrl = await listen(yata);
  const dir = mkdtempSync(join(tmpdir(), 'match-yata-'));
  const store = new Integrations(dir, probeConnection, async () => indexers);
  try {
    await expect(
      store.execute({ action: 'save', kind: 'yata', name: 'Yata', baseUrl, apiKey: 'wrong' }),
    ).rejects.toThrow('rejected');
    const saved = (await store.execute({
      action: 'save',
      kind: 'yata',
      name: 'Yata',
      baseUrl,
      apiKey: token,
    })) as { connection: { detail: string; capabilities: string[] } };
    expect(saved.connection.detail).toBe('Connected · 5 trackers');
    expect(saved.connection.capabilities).toEqual(['tracker-accounts']);

    const first = (await store.execute({ action: 'accounts' })) as {
      accounts: TrackerAccount[];
      unmatched: unknown[];
      failed: string[];
    };
    expect(first.accounts.map((row) => row.indexerId)).toEqual([1, 2]);
    // Highlights 404s on this server, so there are no targets rather than a failure.
    expect(first.accounts[0]!.target).toBeUndefined();
    // The token has no History access either, which only leaves the trends out.
    expect(first.accounts[0]!.uploadGibPerDay).toBeUndefined();
    expect(first.failed).toEqual([]);

    const requests = seen.length;
    await store.execute({ action: 'accounts' });
    expect(seen.length).toBe(requests);
    expect(seen.every((row) => row.agent?.startsWith('xseek'))).toBe(true);
  } finally {
    await store.close();
    await close(yata);
    rmSync(dir, { recursive: true, force: true });
  }
});

it('reports grab impact against buffer and ratio, and nothing for freeleech', () => {
  const impact = grabImpact(account(), 60 * GIB, false)!;
  expect(impact.overBuffer).toBe(true);
  expect(impact.bufferAfterGib).toBeCloseTo(-10);
  expect(impact.ratioAfter).toBeCloseTo(150 / 160);
  expect(grabImpact(account(), 10 * GIB, false)!.overBuffer).toBe(false);
  expect(grabImpact(account(), 60 * GIB, true)).toBeNull();
  expect(grabImpact(account({ bufferGib: undefined }), 60 * GIB, false)!.overBuffer).toBe(false);
});

const row = (indexerId: number, overrides = {}) => ({
  guid: String(indexerId),
  title: 'Show.S01.1080p.WEB-DL-GRP',
  indexerId,
  indexer: `T${indexerId}`,
  size: 60 * GIB,
  seeders: 5,
  ...overrides,
});
const freeleech = { indexerFlags: ['freeleech'] };

it('suggests one row only when it clearly beats the others', () => {
  const accounts = {
    1: account({ indexerId: 1 }),
    2: account({ indexerId: 2, bufferGib: 500 }),
    3: account({ indexerId: 3, bufferGib: 500 }),
  };

  expect(grabScore(row(1), accounts[1])).toBe(-3);
  expect(suggestedGrab([row(1, freeleech), row(2)], accounts)).toMatchObject({
    row: { indexerId: 1 },
    reason: 'Freeleech',
  });
  // The only copy that doesn't overdraw a buffer.
  expect(suggestedGrab([row(1), row(2)], accounts)!.row.indexerId).toBe(2);
  expect(suggestedGrab([row(2), row(3)], accounts)).toBeNull();
  expect(suggestedGrab([row(2), row(3, { seeders: 0 })], accounts)!.row.indexerId).toBe(2);
  expect(suggestedGrab([row(1), row(9)], accounts)).toBeNull();
  expect(suggestedGrab([row(1, freeleech)], accounts)).toBeNull();
  // An unfinished promotion says nothing about whether this grab helps it.
  accounts[2].target = { met: 1, total: 3, remaining: 2 };
  expect(suggestedGrab([row(2), row(3)], accounts)).toBeNull();
});

it('marks the one thing worth knowing about a grab', () => {
  const mark = (
    overrides: Partial<TrackerAccount>,
    rules: Parameters<typeof grabMark>[3] = {},
    gib = 30,
  ) => grabMark(account(overrides), gib * GIB, false, rules);

  expect(grabMark(undefined, GIB, false)).toBeNull();
  expect(grabMark(account(), 60 * GIB, true)).toBeNull();
  expect(mark({})).toEqual({ tone: 'plain', chevrons: 0, label: 'Ratio 1.50 → 1.15' });
  expect(mark({}, {}, 60)).toEqual({
    tone: 'warning',
    chevrons: 1,
    label: 'Over buffer by 10.0 GiB',
  });
  expect(mark({}, { minRatio: 1 }, 60)).toEqual({
    tone: 'danger',
    chevrons: 2,
    label: 'Below 1 minimum',
  });
  expect(mark({}, { ratioless: true }, 60)).toBeNull();
  expect(
    mark({ ratio: 10304.88, uploadedGib: 41219.5, downloadedGib: 4, bufferGib: 41215 }),
  ).toBeNull();

  // A goal beats a small ratio change, and a drawback beats a goal.
  const goal = { seedSizeGib: 400, goal: { rank: 'Elite', seedSizeGib: 425 } };
  expect(mark(goal, {}, 20)).toEqual({ tone: 'goal', chevrons: 1, label: 'Towards Elite' });
  expect(mark(goal)).toEqual({ tone: 'goal', chevrons: 2, label: 'Reaches Elite seed size' });
  expect(mark(goal, {}, 60)!.tone).toBe('warning');
  expect(grabMark(account(goal), 60 * GIB, true)!.tone).toBe('goal');
});

it('warns when a grab goes under the ratio a rank asks for', () => {
  const rules = {
    minRatio: 0.4,
    ranks: [
      { name: 'Power User', minRatio: 1.2 },
      { name: 'Elite', minRatio: 1.4 },
    ],
  };
  const held = account({ group: 'Power User' });
  expect(grabMark(held, 30 * GIB, false, rules)).toEqual({
    tone: 'warning',
    chevrons: 1,
    label: 'Below the 1.2 ratio Power User needs',
  });
  expect(grabImpact(held, 10 * GIB, false, rules)).toMatchObject({
    belowRank: undefined,
    belowNextRank: { name: 'Elite' },
  });
  expect(grabScore(row(1, { size: 30 * GIB }), account({ group: 'Power User' }), rules)).toBe(-1);
  // Over buffer is worse, and a ratio already under the rank's isn't this grab's doing.
  expect(grabMark(held, 60 * GIB, false, rules)?.label).toBe('Over buffer by 10.0 GiB');
  expect(grabImpact({ ...held, ratio: 1.1 }, 30 * GIB, false, rules)!.belowRank).toBeUndefined();
  expect(grabMark(held, 30 * GIB, true, rules)).toBeNull();
});

it('points out grabs that move an account towards its seed size goal', () => {
  const rules = {
    ranks: [
      { name: 'User' },
      { name: 'Elite', minSeedSizeGib: 1000 },
      { name: 'Archivist', track: 'Seeder', minSeedSizeGib: 10240 },
    ],
  };
  const member = account({ group: 'User', seedSizeGib: 900, bufferGib: 500 });
  expect(seedGoal(member, rules)).toEqual({ rank: 'Elite', seedSizeGib: 1000 });
  expect(seedGoal(member, rules, 'Archivist')?.rank).toBe('Archivist');
  expect(seedGoal(member, rules, 'none')).toBeUndefined();
  expect(seedGoal(member, undefined)).toBeUndefined();
  expect(seedGoal({ ...member, seedSizeGib: 1000 }, rules)).toBeUndefined();
  expect(seedGoal({ ...member, seedSizeGib: undefined }, rules)).toBeUndefined();

  const working = { ...member, goal: seedGoal(member, rules) };
  expect(goalNote(working, 60 * GIB)).toEqual({ text: 'Towards Elite', reached: false });
  const missing = 1000 - working.seedSizeGib!;
  expect(goalNote(working, (missing - 1) * GIB)!.reached).toBe(false);
  expect(goalNote(working, missing * GIB)).toEqual({
    text: 'Reaches Elite seed size',
    reached: true,
  });
  expect(goalNote(working, 0.5 * GIB)).toBeNull();
  expect(goalNote(member, 60 * GIB)).toBeNull();

  const accounts = { 1: working, 2: account({ indexerId: 2, bufferGib: 500 }) };
  expect(suggestedGrab([row(1), row(2)], accounts)).toMatchObject({
    row: { indexerId: 1 },
    reason: 'Helps towards Elite',
  });
  // A goal is no reason to overdraw the buffer, and freeleech still wins.
  expect(grabScore(row(1), { ...working, bufferGib: 10 })).toBe(-3);
  expect(suggestedGrab([row(1), row(2, freeleech)], accounts)!.row.indexerId).toBe(2);
});

it('reads upload pace from Yata history', () => {
  const day = 24 * 60 * 60;
  const now = 1_800_000_000;
  const series = (tracker_id: string, field: string, points: unknown[]) => ({
    tracker_id,
    field,
    points,
  });
  const trends = parseYataHistory({
    series: [
      series('a', 'uploaded', [[now - 10 * day, 100], ['bad'], [now, 200]]),
      series('a', 'downloaded', [
        [now - 10 * day, 0],
        [now, 900],
      ]),
      series('b', 'uploaded', [
        [now - day, 100],
        [now, 200],
      ]),
      { field: 'uploaded' },
    ],
  });
  expect([...trends]).toEqual([['a', { uploadGibPerDay: 10 }]]);
  expect(parseYataHistory({ error: 'x' }).size).toBe(0);
  expect(grabImpact(account({ uploadGibPerDay: 10 }), 60 * GIB, false)!.recoveryDays).toBe(6);
});

it('says how long ago Yata refreshed an account', () => {
  const now = 1_800_000_000;
  const ago = (minutes: number) => refreshedAgo(now - minutes * 60, now);
  expect(ago(0)).toBe('Refreshed just now');
  expect(ago(-5)).toBe('Refreshed just now');
  expect(ago(1)).toBe('Refreshed 1 minute ago');
  expect(ago(59)).toBe('Refreshed 59 minutes ago');
  expect(ago(60)).toBe('Refreshed 1 hour ago');
  expect(ago(47 * 60)).toBe('Refreshed 47 hours ago');
  expect(ago(72 * 60)).toBe('Refreshed 3 days ago');
  expect(refreshedAgo(0, now)).toBe('Not refreshed yet');
});

it('describes Yata refresh failures briefly', () => {
  expect(accountProblem(account({ status: 'error', errorKind: 'http_401' }))).toBe(
    'API returned 401',
  );
  expect(accountProblem(account({ status: 'error', errorKind: 'timeout' }))).toBe('API timed out');
  expect(accountProblem(account())).toBeNull();
});
