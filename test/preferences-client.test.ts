import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const FAVORITES = 'xseek-match-important';
const EXCLUDED = 'xseek-match-excluded-trackers';

type Hook = (key: string, value: string, when: 'before' | 'after') => Response | void;
let server: { values: Record<string, string>; revisions: Record<string, number> };
let hook: Hook;

function store(key: string, value: string) {
  server.values[key] = value;
  server.revisions[key] = (server.revisions[key] || 0) + 1;
}

beforeEach(() => {
  vi.resetModules();
  server = { values: {}, revisions: {} };
  hook = () => {};
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit = {}) => {
    if (!init.method) return Response.json({ ...server, imported: true });
    const body = JSON.parse(String(init.body));
    const [key, value] = Object.entries(body.values)[0] as [string, string];
    const refused = hook(key, value, 'before');
    if (refused) return refused;
    if ((server.revisions[key] || 0) !== body.expected[key])
      return Response.json({}, { status: 409 });
    store(key, value);
    return hook(key, value, 'after') ?? Response.json(server);
  });
});
afterEach(() => vi.unstubAllGlobals());

async function load() {
  const client = await import('../src/web/match/settings/common/preferences');
  await client.loadPreferences();
  return client;
}
const offline: Hook = () => {
  throw new Error('offline');
};

it('retrying does not overwrite an edit made during the retry', async () => {
  const { preferences } = await load();
  hook = offline;
  await preferences.setItem(FAVORITES, '[1]');
  await preferences.setItem(EXCLUDED, '[1]');
  expect(preferences.status()).toBe('failed');

  let edited = false;
  hook = (key) => {
    if (key !== FAVORITES || edited) return;
    edited = true;
    void preferences.setItem(EXCLUDED, '[2]');
  };
  await preferences.retry();
  expect(await preferences.flush()).toBe(true);
  expect(server.values[EXCLUDED]).toBe('[2]');
  expect(preferences.getItem(EXCLUDED)).toBe('[2]');
});

it('an edit made while its own save is running is sent too', async () => {
  const { preferences } = await load();
  let edited = false;
  hook = () => {
    if (edited) return;
    edited = true;
    void preferences.setItem(FAVORITES, '[2]');
  };
  await preferences.setItem(FAVORITES, '[1]');
  expect(await preferences.flush()).toBe(true);
  expect(server.values[FAVORITES]).toBe('[2]');
});

it('a save whose reply was lost is recognised instead of reported as a conflict', async () => {
  const { preferences } = await load();
  const loseReply: Hook = (_key, _value, when) => {
    if (when === 'after') throw new Error('reply lost');
  };
  hook = loseReply;
  await preferences.setItem(FAVORITES, '[1]');
  hook = () => {};
  expect(await preferences.retry()).toBe(true);
  expect(preferences.status()).toBe('clean');

  hook = loseReply;
  await preferences.setItem(FAVORITES, '[2]');
  hook = () => {};
  expect(await preferences.setItem(FAVORITES, '[3]')).toBe(true);
  expect(server.values[FAVORITES]).toBe('[3]');
});

it('an edit from another tab is still a conflict and is not overwritten', async () => {
  const { preferences } = await load();
  store(FAVORITES, '[9]');
  expect(await preferences.setItem(FAVORITES, '[1]')).toBe(false);
  expect(preferences.status()).toBe('conflict');
  expect(await preferences.retry()).toBe(false);
  expect(server.values[FAVORITES]).toBe('[9]');
  // Other preferences keep saving.
  expect(await preferences.setItem(EXCLUDED, '[1]')).toBe(true);
});

it('an edit refused by an expired session is saved after signing in again', async () => {
  const { preferences, loadPreferences } = await load();
  hook = () => Response.json({}, { status: 401 });
  await preferences.setItem(FAVORITES, '[1]');
  hook = () => {};
  await loadPreferences();
  expect(preferences.getItem(FAVORITES)).toBe('[1]');
  expect(await preferences.flush()).toBe(true);
  expect(server.values[FAVORITES]).toBe('[1]');
});
