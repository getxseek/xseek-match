import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { externalLookupKey } from '../src/contracts/preferences';
import { createApp } from '../src/server/http';
import {
  ExternalLookupService,
  normalizeImdbSuggestions,
  normalizeTmdbRow,
  normalizeTvdbRow,
  parseExternalQuery,
} from '../src/server/services/external-lookup';
import { Integrations } from '../src/server/services/integrations-service';
import { PreferencesStore } from '../src/server/storage/preferences-store';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`),
    ),
  );
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe('external lookup parsing and normalization', () => {
  it('parses direct IDs and text queries safely', () => {
    expect(parseExternalQuery('  TT0903747  ')).toEqual({ kind: 'imdb', id: 'tt0903747' });
    expect(parseExternalQuery('tmdb:550')).toEqual({ kind: 'tmdb', id: 550 });
    expect(parseExternalQuery('TVDB:81189')).toEqual({ kind: 'tvdb', id: 81189 });
    expect(parseExternalQuery('tmdb:0')).toEqual({ kind: 'text', query: 'tmdb:0' });
    expect(parseExternalQuery('Severance')).toEqual({ kind: 'text', query: 'Severance' });
  });

  it('normalizes IMDb suggestions, filtering people/games and allowing Amazon posters', () => {
    const payload = {
      d: [
        {
          id: 'tt0903747',
          l: 'Breaking Bad',
          qid: 'tvSeries',
          y: 2008,
          i: { imageUrl: 'https://m.media-amazon.com/images/M/MV5B._V1_.jpg' },
        },
        {
          id: 'tt0137523',
          l: 'Fight Club',
          qid: 'movie',
          y: 1999,
          i: { imageUrl: 'https://evil.example/poster.jpg' },
        },
        { id: 'nm0186505', l: 'Bryan Cranston', qid: 'name' },
        { id: 'tt9999999', l: 'Some Game', qid: 'videoGame', y: 2020 },
      ],
    };

    const all = normalizeImdbSuggestions(payload, 'all');
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({
      key: 'imdb:tt0903747',
      title: 'Breaking Bad',
      year: 2008,
      kind: 'sonarr',
      id: 0,
      source: 'IMDb',
      imdb: 'tt0903747',
      poster: 'https://m.media-amazon.com/images/M/MV5B._V1_.jpg',
      fallback: true,
    });
    expect(all[1]).toMatchObject({
      key: 'imdb:tt0137523',
      kind: 'radarr',
      poster: undefined,
    });
    expect(normalizeImdbSuggestions(payload, 'sonarr')).toHaveLength(1);
    expect(normalizeImdbSuggestions(payload, 'radarr')).toHaveLength(1);
  });

  it('normalizes TMDB movie and TV payloads', () => {
    const movie = normalizeTmdbRow(
      {
        id: 550,
        title: 'Fight Club',
        original_title: 'Fight Club',
        release_date: '1999-10-15',
        poster_path: '/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg',
        external_ids: { imdb_id: 'tt0137523' },
      },
      'radarr',
    );
    expect(movie).toMatchObject({
      key: 'radarr:550',
      title: 'Fight Club',
      originalTitle: undefined,
      year: 1999,
      kind: 'radarr',
      id: 550,
      imdb: 'tt0137523',
      poster: 'https://image.tmdb.org/t/p/original/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg',
      source: 'TMDB',
      fallback: true,
    });

    const tv = normalizeTmdbRow(
      {
        id: 1396,
        name: 'Breaking Bad',
        original_name: 'Breaking Bad Original',
        first_air_date: '2008-01-20',
        seasons: [{ season_number: 0 }, { season_number: 1 }, { season_number: 2 }],
        external_ids: { imdb_id: 'tt0903747', tvdb_id: 81189 },
      },
      'sonarr',
    );
    expect(tv).toMatchObject({
      key: 'sonarr:81189',
      title: 'Breaking Bad',
      originalTitle: 'Breaking Bad Original',
      year: 2008,
      kind: 'sonarr',
      id: 81189,
      tmdbId: 1396,
      imdb: 'tt0903747',
      seasons: [1, 2],
      source: 'TMDB',
      fallback: true,
    });
  });

  it('normalizes TVDB search and extended payloads with remote IDs and relative posters', () => {
    const tv = normalizeTvdbRow({
      tvdb_id: '81189',
      type: 'series',
      name: 'Breaking Bad',
      year: '2008',
      image_url: '/banners/posters/81189-22.jpg',
      aliases: ['BrBa'],
      seasons: [
        { number: 0, type: { id: 1 } },
        { number: 1, type: { id: 1 } },
        { number: 99, type: { id: 2 } },
      ],
      remote_ids: [
        { id: 'tt0903747', type: 2, sourceName: 'IMDB' },
        { id: '1396', type: 12, sourceName: 'TheMovieDB.com' },
      ],
    });
    expect(tv).toMatchObject({
      key: 'sonarr:81189',
      kind: 'sonarr',
      id: 81189,
      tmdbId: 1396,
      imdb: 'tt0903747',
      year: 2008,
      poster: 'https://artworks.thetvdb.com/banners/posters/81189-22.jpg',
      aliases: ['BrBa'],
      seasons: [1],
      source: 'TVDB',
      fallback: true,
    });
  });
});

describe('ExternalLookupService providers and security', () => {
  it('supports TMDB v3/v4 auth, direct IDs, and falls back to IMDb when keyed search is empty', async () => {
    const calls: Array<{ url: string; auth?: string }> = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      calls.push({ url: url.pathname + url.search, auth: req.headers.authorization });
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/3/search/movie') {
        expect(url.searchParams.get('api_key')).toBe('tmdb-secret-key');
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      if (url.pathname === '/3/search/tv') {
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      if (url.pathname === '/3/movie/550') {
        res.end(
          JSON.stringify({
            id: 550,
            title: 'Fight Club',
            release_date: '1999-10-15',
            external_ids: { imdb_id: 'tt0137523' },
          }),
        );
        return;
      }
      if (url.pathname === '/3/tv/550') {
        res.statusCode = 404;
        res.end('{}');
        return;
      }
      if (url.pathname === '/suggestion/o/obscure.json') {
        res.end(
          JSON.stringify({
            d: [{ id: 'tt1112223', l: 'Obscure Show', qid: 'tvSeries', y: 2021 }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    const base = await listen(server);
    cleanups.push(() => close(server));

    const service = new ExternalLookupService({
      env: { TMDB_API_KEY: 'tmdb-secret-key' },
      baseUrls: { imdb: base, tmdb: base, tvdb: base },
    });

    const direct = await service.lookup('tmdb:550', 'all');
    expect(direct.failed).toBe(false);
    expect(direct.providers).toEqual(['TMDB']);
    expect(direct.results).toHaveLength(1);
    expect(direct.results[0]).toMatchObject({
      key: 'radarr:550',
      id: 550,
      imdb: 'tt0137523',
      title: 'Fight Club',
    });

    const fallback = await service.lookup('Obscure', 'all');
    expect(fallback.failed).toBe(false);
    expect(fallback.providers).toEqual(['IMDb']);
    expect(fallback.results[0]).toMatchObject({
      key: 'imdb:tt1112223',
      title: 'Obscure Show',
      source: 'IMDb',
    });

    const bearerService = new ExternalLookupService({
      env: { TMDB_API_KEY: 'eyJ.bearer.token' },
      baseUrls: { imdb: base, tmdb: base, tvdb: base },
    });
    await bearerService.lookup('tmdb:550', 'radarr');
    expect(calls.at(-1)?.auth).toBe('Bearer eyJ.bearer.token');
    expect(calls.at(-1)?.url).not.toContain('api_key');
  });

  it('caches TVDB login tokens and retries once on 401 without leaking API keys', async () => {
    let logins = 0;
    let searchAttempts = 0;
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/v4/login') {
        logins++;
        res.end(JSON.stringify({ status: 'success', data: { token: `jwt-${logins}` } }));
        return;
      }
      if (url.pathname === '/v4/search') {
        searchAttempts++;
        if (searchAttempts === 2 && req.headers.authorization === 'Bearer jwt-1') {
          res.statusCode = 401;
          res.end('invalid token body secret');
          return;
        }
        res.end(
          JSON.stringify({
            status: 'success',
            data: [{ tvdb_id: '81189', type: 'series', name: 'Breaking Bad', year: '2008' }],
          }),
        );
        return;
      }
      if (url.pathname === '/v4/series/81189/extended') {
        expect(req.headers.authorization).toBe('Bearer jwt-2');
        res.end(
          JSON.stringify({
            status: 'success',
            data: {
              id: 81189,
              name: 'Breaking Bad',
              year: '2008',
              seasons: [{ number: 1, type: { id: 1 } }],
              remoteIds: [{ id: 'tt0903747', type: 2, sourceName: 'IMDB' }],
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    const base = await listen(server);
    cleanups.push(() => close(server));

    const service = new ExternalLookupService({
      env: { TVDB_API_KEY: 'tvdb-secret-key' },
      baseUrls: { imdb: base, tmdb: base, tvdb: base },
    });

    const first = await service.lookup('Breaking Bad', 'sonarr');
    expect(first.results[0]?.id).toBe(81189);
    expect(logins).toBe(1);

    // Second search hits 401 on jwt-1, re-logs in once (jwt-2), and succeeds on retry.
    const second = await service.lookup('Breaking Bad', 'sonarr');
    expect(second.results[0]?.id).toBe(81189);
    expect(logins).toBe(2);
    expect(searchAttempts).toBe(3);

    // Direct tvdb:81189 reuses jwt-2 without logging in again.
    const direct = await service.lookup('tvdb:81189', 'sonarr');
    expect(direct.results[0]).toMatchObject({
      key: 'sonarr:81189',
      imdb: 'tt0903747',
      seasons: [1],
    });
    expect(logins).toBe(2);
  });

  it('rejects redirects and blocked or unexpected hosts', async () => {
    const server = createServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', 'http://169.254.169.254/latest');
      res.end();
    });
    const base = await listen(server);
    cleanups.push(() => close(server));

    const service = new ExternalLookupService({
      baseUrls: { imdb: base, tmdb: base, tvdb: base },
    });
    const redirected = await service.lookup('Show', 'all');
    expect(redirected.failed).toBe(true);
    expect(redirected.results).toEqual([]);

    const blocked = new ExternalLookupService({
      baseUrls: { imdb: 'http://169.254.169.254' },
    });
    const blockedResult = await blocked.lookup('Show', 'all');
    expect(blockedResult.failed).toBe(true);
    expect(blockedResult.results).toEqual([]);
  });
});

describe('TitleLookup integration and kill switches', () => {
  it('falls back on empty *arr and *arr failure, but skips external lookup when *arr succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'match-ext-fallback-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    let arrShouldFail = false;
    let arrCalls = 0;
    const arrServer = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v3/series') {
        res.end('[]');
        return;
      }
      arrCalls++;
      if (arrShouldFail) {
        res.statusCode = 500;
        res.end('error');
        return;
      }
      res.end(JSON.stringify([{ title: 'Arr Show', year: 2024, tvdbId: 444 }]));
    });
    const arrBase = await listen(arrServer);
    cleanups.push(() => close(arrServer));

    let imdbCalls = 0;
    const imdbServer = createServer((_req, res) => {
      imdbCalls++;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          d: [
            {
              id: 'tt0903747',
              l: 'Breaking Bad',
              qid: 'tvSeries',
              y: 2008,
            },
            {
              id: 'tt0137523',
              l: 'Fight Club',
              qid: 'movie',
              y: 1999,
            },
          ],
        }),
      );
    });
    const imdbBase = await listen(imdbServer);
    cleanups.push(() => close(imdbServer));

    const prefs = new PreferencesStore(join(dir, 'match.sqlite'));
    const store = new Integrations(
      dir,
      async () => 'Connected',
      async () => [],
      {
        preferences: prefs,
        externalLookup: new ExternalLookupService({
          baseUrls: { imdb: imdbBase, tmdb: imdbBase, tvdb: imdbBase },
        }),
      },
    );
    cleanups.push(async () => {
      await store.close();
      prefs.close();
    });

    // 1. Empty *arr -> runs external fallback and caches success.
    const emptyArr = (await store.execute({
      action: 'lookup',
      title: 'Breaking Bad',
      contentType: 'tv',
    })) as any;
    expect(emptyArr.instances).toBe(0);
    expect(emptyArr.fallback).toBe(true);
    expect(emptyArr.matches).toHaveLength(1);
    expect(emptyArr.matches[0]).toMatchObject({
      key: 'imdb:tt0903747',
      title: 'Breaking Bad',
      source: 'IMDb',
      fallback: true,
    });
    expect(imdbCalls).toBe(1);

    // Cached on repeat.
    const cached = (await store.execute({
      action: 'lookup',
      title: 'Breaking Bad',
      contentType: 'tv',
    })) as any;
    expect(cached.cached).toBe(true);
    expect(imdbCalls).toBe(1);

    // 2. Configure Sonarr and succeed -> skips external fallback.
    await store.execute({
      action: 'save',
      kind: 'sonarr',
      name: 'Main',
      baseUrl: arrBase,
      apiKey: 'arr-key',
    });
    const fromArr = (await store.execute({
      action: 'lookup',
      title: 'Arr Show',
      contentType: 'tv',
    })) as any;
    expect(fromArr.instances).toBe(1);
    expect(fromArr.fallback).toBeUndefined();
    expect(fromArr.matches[0].title).toBe('Arr Show');
    expect(arrCalls).toBe(1);
    expect(imdbCalls).toBe(1);

    // 3. *arr fails -> falls back to IMDb without caching failed *arr state.
    arrShouldFail = true;
    const arrFailed = (await store.execute({
      action: 'lookup',
      title: 'Fight Club',
      contentType: 'all',
    })) as any;
    expect(arrFailed.instances).toBe(1);
    expect(arrFailed.failed).toBe(1);
    expect(arrFailed.fallback).toBe(true);
    expect(arrFailed.matches).toHaveLength(2);
    expect(imdbCalls).toBe(2);

    // *arr recovers -> next lookup hits *arr again instead of cached fallback.
    arrShouldFail = false;
    const recovered = (await store.execute({
      action: 'lookup',
      title: 'Fight Club',
      contentType: 'all',
    })) as any;
    expect(recovered.failed).toBe(0);
    expect(recovered.matches[0].title).toBe('Arr Show');
  });

  it('respects EXTERNAL_LOOKUP_ENABLED=false and in-app preference toggle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'match-ext-disabled-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    let imdbCalls = 0;
    const imdbServer = createServer((_req, res) => {
      imdbCalls++;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ d: [{ id: 'tt0903747', l: 'Breaking Bad', qid: 'tvSeries' }] }));
    });
    const imdbBase = await listen(imdbServer);
    cleanups.push(() => close(imdbServer));

    const prefs = new PreferencesStore(join(dir, 'match.sqlite'));
    prefs.save({ [externalLookupKey]: 'true' });

    const envDisabledStore = new Integrations(
      dir,
      async () => 'Connected',
      async () => [],
      {
        env: { EXTERNAL_LOOKUP_ENABLED: 'false' },
        preferences: prefs,
        externalLookup: new ExternalLookupService({
          baseUrls: { imdb: imdbBase, tmdb: imdbBase, tvdb: imdbBase },
        }),
      },
    );
    cleanups.push(async () => envDisabledStore.close());

    expect(envDisabledStore.externalLookupStatus()).toEqual({
      envEnabled: false,
      enabled: false,
      providers: { imdb: true, tmdb: false, tvdb: false },
    });
    const envBlocked = (await envDisabledStore.execute({
      action: 'lookup',
      title: 'Breaking Bad',
      contentType: 'tv',
    })) as any;
    expect(envBlocked.matches).toEqual([]);
    expect(imdbCalls).toBe(0);

    // When env allows it, preference false disables external lookup.
    prefs.save({ [externalLookupKey]: 'false' });
    const prefDisabledStore = new Integrations(
      dir,
      async () => 'Connected',
      async () => [],
      {
        env: { EXTERNAL_LOOKUP_ENABLED: 'true' },
        preferences: prefs,
        externalLookup: new ExternalLookupService({
          baseUrls: { imdb: imdbBase, tmdb: imdbBase, tvdb: imdbBase },
        }),
      },
    );
    cleanups.push(async () => {
      await prefDisabledStore.close();
      prefs.close();
    });

    expect(prefDisabledStore.externalLookupStatus().enabled).toBe(false);
    const prefBlocked = (await prefDisabledStore.execute({
      action: 'lookup',
      title: 'Breaking Bad',
      contentType: 'tv',
    })) as any;
    expect(prefBlocked.matches).toEqual([]);
    expect(imdbCalls).toBe(0);

    // Enabling preference immediately turns fallback on.
    prefs.save({ [externalLookupKey]: 'true' });
    expect(prefDisabledStore.externalLookupStatus().enabled).toBe(true);
    const allowed = (await prefDisabledStore.execute({
      action: 'lookup',
      title: 'Breaking Bad',
      contentType: 'tv',
    })) as any;
    expect(allowed.matches).toHaveLength(1);
    expect(imdbCalls).toBe(1);
  });

  it('forces externalLookupKey disabled in HTTP preferences and integrations routes when EXTERNAL_LOOKUP_ENABLED=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'match-ext-http-'));
    const origin = 'http://127.0.0.1:5199';
    const app = createApp(
      {
        APP_ORIGIN: origin,
        EXTERNAL_LOOKUP_ENABLED: 'false',
        TMDB_API_KEY: 'tmdb-secret-do-not-expose',
      },
      dir,
      dir,
    );
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => app.close(() => resolve()));
      await app.drain();
      rmSync(dir, { recursive: true, force: true });
    });

    const setup = await fetch(base + '/api/auth/setup', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'test-password' }),
    });
    const csrf = (await setup.json()).csrf;
    const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;

    const integrationsRes = await fetch(base + '/api/match/integrations', {
      headers: { Cookie: cookie },
    });
    const integrationsBody = await integrationsRes.text();
    expect(integrationsBody).not.toContain('tmdb-secret-do-not-expose');
    expect(JSON.parse(integrationsBody).externalLookup).toEqual({
      envEnabled: false,
      enabled: false,
      providers: { imdb: true, tmdb: true, tvdb: false },
    });

    const prefsGet = await (
      await fetch(base + '/api/match/preferences', { headers: { Cookie: cookie } })
    ).json();
    expect(prefsGet.values[externalLookupKey]).toBe('false');

    const prefsPut = await (
      await fetch(base + '/api/match/preferences', {
        method: 'PUT',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
          Cookie: cookie,
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({
          values: { [externalLookupKey]: 'true' },
          expected: { [externalLookupKey]: 0 },
        }),
      })
    ).json();
    expect(prefsPut.values[externalLookupKey]).toBe('false');
  });
});
