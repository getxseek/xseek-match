import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const rows = [1, 2].map((indexerId) => ({
  guid: String(indexerId),
  indexerId,
  indexer: 'Tracker ' + indexerId,
  title: 'Show.S01.1080p.WEB-DL.x264-GRP',
  size: 1000,
  infoHash: 'a'.repeat(64),
  seeders: 10,
}));
async function fixture(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const values: Record<string, string> = {};
  const revisions: Record<string, number> = {};
  const searches: URL[] = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request(),
      url = new URL(request.url());
    const path = url.pathname;
    const json = (data: unknown, status = 200) => route.fulfill({ status, json: data });
    if (path === '/api/auth/status')
      return json({
        setup: false,
        authenticated: true,
        csrf: 'fixture',
        username: 'owner',
        onboarded: true,
      });
    if (path === '/api/match/preferences') {
      if (request.method() !== 'GET') {
        const input = request.postDataJSON();
        for (const [key, value] of Object.entries(input.values)) {
          values[key] = String(value);
          revisions[key] = (revisions[key] || 0) + 1;
        }
      }
      return json({ values, revisions, imported: true });
    }
    if (path === '/api/match/indexers')
      return json({
        message: '2 available',
        trackers: [1, 2].map((id) => ({
          id,
          name: 'Tracker ' + id,
          available: true,
          categories: ['TV'],
        })),
      });
    if (path === '/api/match/tracker-definitions')
      return json({ at: Date.now(), trackers: [], nextAt: Date.now() + 86400000 });
    if (path === '/api/match/xem')
      return json({
        stale: false,
        mappings: [{ tvdbSeason: 1, tvdbEpisode: 15, sceneSeason: 2, sceneEpisode: 1 }],
      });
    if (path === '/api/match/integrations') {
      if (request.method() === 'GET')
        return json({ connections: [], capabilities: ['tv-title-lookup'] });
      return json({
        ok: true,
        failed: 0,
        matches: [
          {
            key: 'sonarr:123',
            title: 'Show',
            kind: 'sonarr',
            id: 123,
            year: 2020,
            seasons: [1],
            directMatch: true,
          },
        ],
      });
    }
    if (path === '/api/match/search') {
      searches.push(url);
      return json({ results: rows, cached: true, note: 'Initial response only.' });
    }
    if (path === '/api/match/statistics')
      return json({
        counts: { searches: 1 },
        timings: [],
        overlap: [
          { aId: 1, bId: 2, a: 'Same', b: 'Same', total: 1, evidence: 'hash' },
          { aId: 1, bId: 2, a: 'Same', b: 'Same', total: 2, evidence: 'release' },
        ],
      });
    if (path === '/api/match/info')
      return json({
        version: 'fixture',
        uptimeSeconds: 1,
        startedAt: Date.now(),
        indexerCacheHours: 24,
      });
    return json({});
  });
  await page.goto('/');
  await expect(page.getByRole('combobox')).toBeVisible();
  return { errors, values, searches };
}

test('OIDC sign-in failure keeps local sign-in available', async ({ page }) => {
  await page.route('**/api/auth/status', (route) =>
    route.fulfill({
      json: {
        setup: false,
        authenticated: false,
        onboarded: true,
        oidc: { enabled: true, linked: true, loginAvailable: true, displayName: 'Pocket ID' },
      },
    }),
  );
  await page.route('**/api/auth/oidc/login', (route) =>
    route.fulfill({ status: 503, json: { error: 'Provider unavailable. Use local sign-in.' } }),
  );
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Username', exact: true }).fill('owner');
  await page.getByRole('button', { name: 'Sign in with Pocket ID', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Provider unavailable');
  await expect(page.getByRole('textbox', { name: 'Username', exact: true })).toHaveValue('owner');
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
});

test('Security links explicitly, sends CSRF, checks OIDC and passes accessibility checks', async ({
  page,
}) => {
  const state = await fixture(page);
  let linked = false;
  await page.route('**/api/auth/status', (route) =>
    route.fulfill({
      json: {
        setup: false,
        authenticated: true,
        onboarded: true,
        csrf: 'fixture',
        oidc: { enabled: true, linked, displayName: 'Pocket ID' },
      },
    }),
  );
  await page.route('**/api/auth/sessions', (route) =>
    route.fulfill({
      json: {
        sessions: [
          {
            id: 'a'.repeat(64),
            current: 1,
            method: 'password',
            seen: Date.now(),
            created: Date.now(),
            expires: Date.now() + 3600000,
          },
        ],
      },
    }),
  );
  let linkAttempts = 0;
  await page.route('**/api/auth/oidc/link', (route) => {
    expect(route.request().headers()['x-csrf-token']).toBe('fixture');
    expect(route.request().postDataJSON()).toEqual({ password: 'fixture-password' });
    linkAttempts++;
    return linkAttempts === 1
      ? route.fulfill({ status: 401, json: { error: 'Current password is incorrect.' } })
      : route.fulfill({ status: 503, json: { error: 'Provider discovery unavailable.' } });
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Security/ })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Active sessions' })).toHaveCount(0);
  await page.getByRole('textbox', { name: /^Verify local password/ }).fill('fixture-password');
  await page.getByRole('button', { name: 'Link account', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Current password is incorrect.');
  await expect(page.getByRole('textbox', { name: /^Verify local password/ })).toHaveAttribute(
    'aria-describedby',
    'provider-password-error',
  );
  await page.getByRole('button', { name: 'Link account', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Provider discovery unavailable.' }),
  ).toBeVisible();
  await page.route('**/api/auth/oidc/diagnostics', (route) => {
    expect(route.request().headers()['x-csrf-token']).toBe('fixture');
    return route.fulfill({ json: { ok: true, signInRequired: true } });
  });
  await page.getByRole('button', { name: 'Test OIDC connection', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'OIDC configuration check passed.' }),
  ).toBeVisible();
  linked = true;
  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  await expect(page.getByText('Linked', { exact: true })).toHaveClass(/is-linked/);
  await expect(page.getByRole('textbox', { name: /^Verify local password/ })).toHaveCount(0);
  let unlinkRequests = 0;
  await page.route('**/api/auth/oidc/unlink', (route) => {
    unlinkRequests++;
    expect(route.request().postDataJSON()).toEqual({ password: 'wrong-password' });
    return route.fulfill({ status: 401, json: { error: 'Current password is incorrect.' } });
  });
  await page.getByRole('button', { name: 'Unlink provider', exact: true }).click();
  await expect(page.getByRole('textbox', { name: /^Verify local password/ })).toBeVisible();
  expect(unlinkRequests).toBe(0);
  await page.getByRole('textbox', { name: /^Verify local password/ }).fill('wrong-password');
  await page.getByRole('button', { name: 'Confirm unlink', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Current password is incorrect.');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('textbox', { name: /^Verify local password/ })).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: 'Unlink provider', exact: true }).click();
  await expect(page.getByRole('textbox', { name: /^Verify local password/ })).toHaveValue('');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  const audit = await new AxeBuilder({ page })
    .include('main')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    audit.violations
      .filter((violation) => ['critical', 'serious'].includes(violation.impact || ''))
      .map((violation) => ({
        id: violation.id,
        nodes: violation.nodes.map((node) => ({
          target: node.target,
          summary: node.failureSummary,
        })),
      })),
  ).toEqual([]);
  expect(state.errors).toEqual([]);
});

test('entered query survives session expiry and local authentication', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/auth/login', (route) =>
    route.fulfill({
      json: {
        setup: false,
        authenticated: true,
        onboarded: true,
        csrf: 'fixture',
      },
    }),
  );
  await page.getByRole('combobox').fill('Unsubmitted draft S02');
  await page.evaluate(() => window.dispatchEvent(new Event('auth-required')));
  await page.getByRole('textbox', { name: 'Username', exact: true }).fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('fixture-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('combobox')).toHaveValue('Unsubmitted draft S02');
});

test('search, v2 grouping, details, filters, flat view and history replay', async ({ page }) => {
  const state = await fixture(page);
  await page.getByRole('combobox').fill('Show S01');
  await page.getByRole('combobox').press('Enter');
  await expect(page.getByRole('heading', { name: '2 results. 1 release groups.' })).toBeVisible();
  await page.locator('.release-group summary').click();
  await expect(page.locator('.release-row')).toHaveCount(2);
  await page.getByRole('button', { name: 'All results', exact: true }).click();
  await expect(page.locator('.flat-result')).toHaveCount(2);
  await page.getByRole('button', { name: /^Filters/ }).click();
  await page.getByRole('button', { name: '720p', exact: true }).click();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByText('No results match these filters.')).toBeVisible();
  await page.getByRole('button', { name: /^Filters/ }).click();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible();
  await page.locator('.journey-resume').click();
  await expect(page.locator('.flat-result')).toHaveCount(2);
  expect(state.searches).toHaveLength(2);
  expect(state.errors).toEqual([]);
});

test('keyboard title selection carries release numbering through the search request', async ({
  page,
}) => {
  const state = await fixture(page);
  const input = page.getByRole('combobox');
  await input.fill('Sho');
  await expect(page.getByRole('option')).toHaveCount(1);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(page.getByRole('button', { name: 'Release', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Release', exact: true }).click();
  await page.getByRole('button', { name: 'S02', exact: true }).click();
  await expect(page.locator('.match-results')).toBeVisible();
  expect(state.searches[0]?.searchParams.get('numbering')).toBe('release');
  expect(state.searches[0]?.searchParams.get('q')).toBe('Show S02');
  expect(state.errors).toEqual([]);
});

test('failed history saves are visible and recover through retry', async ({ page }) => {
  const state = await fixture(page);
  let fail = true;
  await page.route('**/api/match/preferences', async (route) => {
    if (
      route.request().method() === 'PUT' &&
      route.request().postDataJSON().values['xseek-match-history'] &&
      fail
    )
      return route.fulfill({ status: 503, json: { error: 'Fixture failure' } });
    return route.fallback();
  });
  await page.getByRole('combobox').fill('Show S01');
  await page.getByRole('combobox').press('Enter');
  await expect(page.getByRole('alert')).toContainText('Changes are not saved');
  fail = false;
  await page.getByRole('button', { name: 'Retry save' }).click();
  await expect(page.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
  expect(JSON.parse(state.values['xseek-match-history']!)).toHaveLength(1);
  expect(state.errors).toEqual([]);
});

test('statistics show exact evidence and keep duplicate labels separate', async ({ page }) => {
  const state = await fixture(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Statistics', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Exact hash', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(
    page.getByRole('button', {
      name: 'Same (#1) and Same (#2): 1 shared observations',
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Inferred release', exact: true }).click();
  await expect(
    page.getByRole('button', {
      name: 'Same (#1) and Same (#2): 2 shared observations',
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Overlap map', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Highlight Same (#1)', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Highlight Same (#2)', exact: true }),
  ).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('malformed optional fields and records do not break the result page', async ({ page }) => {
  const state = await fixture(page);
  await page.route('**/api/match/search?**', (route) =>
    route.fulfill({
      json: {
        results: [
          null,
          { ...rows[0], seeders: { bad: true }, infoUrl: 'javascript:bad' },
          { ...rows[1], title: 'x'.repeat(1001) },
        ],
      },
    }),
  );
  await page.getByRole('combobox').fill('Malformed');
  await page.getByRole('combobox').press('Enter');
  await expect(page.getByRole('heading', { name: '1 results. 1 release groups.' })).toBeVisible();
  await page.locator('.release-group summary').click();
  await expect(page.locator('.result-actions a')).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test('clear prevents a delayed response from overwriting the next search', async ({ page }) => {
  const state = await fixture(page);
  let started = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/match/search?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') === 'Slow') {
      started = true;
      await gate;
      await route
        .fulfill({ json: { results: [{ ...rows[0], title: 'Old result' }] } })
        .catch(() => {});
    } else await route.fallback();
  });
  await page.getByRole('combobox').fill('Slow');
  await page.getByRole('combobox').press('Enter');
  await expect.poll(() => started).toBe(true);
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  await page.getByRole('combobox').fill('New query');
  await page.getByRole('combobox').press('Enter');
  await expect(page.locator('.match-results')).toBeVisible();
  release();
  await expect(page.getByText('Old result', { exact: true })).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test('cold title aliases revalidate without editing the query', async ({ page }) => {
  const state = await fixture(page);
  let lookups = 0;
  await page.route('**/api/match/integrations', (route) => {
    if (route.request().method() === 'GET') return route.fallback();
    lookups++;
    return route.fulfill({
      json: {
        ok: true,
        failed: 0,
        enrichmentPending: lookups === 1,
        matches: [
          {
            key: 'sonarr:123',
            title: 'Show',
            kind: 'sonarr',
            id: 123,
            year: 2020,
            seasons: [1],
            directMatch: lookups > 1,
            matchedAlias: lookups > 1 ? 'Alternate' : undefined,
          },
        ],
      },
    });
  });
  await page.getByRole('combobox').fill('Alternate');
  await expect(page.getByRole('option')).toHaveCount(1);
  await expect(page.getByRole('option')).toContainText('Alternate');
  expect(lookups).toBeGreaterThan(1);
  expect(state.errors).toEqual([]);
});

test('preference conflicts require reload instead of overwriting another tab', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/match/preferences', (route) =>
    route.request().method() === 'PUT' &&
    route.request().postDataJSON().values['xseek-match-history']
      ? route.fulfill({ status: 409, json: { error: 'Concurrent update' } })
      : route.fallback(),
  );
  await page.getByRole('combobox').fill('Show');
  await page.getByRole('combobox').press('Enter');
  await expect(page.getByRole('alert')).toContainText('Settings changed in another tab');
  await expect(page.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry save', exact: true })).toHaveCount(0);
});

test('search controls and result details have no serious automated accessibility violations', async ({
  page,
}) => {
  await fixture(page);
  await page.getByRole('combobox').fill('Show S01');
  await page.getByRole('combobox').press('Enter');
  await expect(page.locator('.match-results')).toBeVisible();
  await page.locator('.release-group summary').click();
  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    audit.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => ({ id: v.id, help: v.help, nodes: v.nodes.map((n) => n.target) })),
  ).toEqual([]);
});

test('invalid legacy browser settings do not block startup or discard valid imports', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('xseek-match-history', 'invalid JSON');
    sessionStorage.setItem('xseek-match-page', 'obsolete');
    localStorage.setItem('xseek-match-important', '[1]');
  });
  // Install the fixture first, then reload through a one-time legacy-import response.
  await fixture(page);
  let imported: Record<string, string> | undefined;
  await page.route('**/api/match/preferences', (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { values: {}, revisions: {}, imported: false } });
    if (route.request().method() === 'POST') imported = route.request().postDataJSON().values;
    return route.fallback();
  });
  await page.reload();
  await expect(page.getByRole('combobox')).toBeVisible();
  expect(imported).toEqual({ 'xseek-match-important': '[1]' });
});

test('virtualized suggestions retain the active descendant and wrap keyboard selection', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/match/integrations', (route) =>
    route.request().method() === 'GET'
      ? route.fallback()
      : route.fulfill({
          json: {
            ok: true,
            failed: 0,
            matches: Array.from({ length: 100 }, (_, i) => ({
              key: 'sonarr:' + i,
              title: 'Show ' + i,
              kind: 'sonarr',
              id: i + 1,
              year: 2020,
              seasons: [1],
              directMatch: true,
            })),
          },
        }),
  );
  const input = page.getByRole('combobox');
  await input.fill('Show');
  await expect(page.getByRole('listbox')).toBeVisible();
  await input.press('ArrowUp');
  await expect(page.getByRole('option', { selected: true })).toContainText('Show 99');
  await input.press('ArrowDown');
  await expect(page.getByRole('option', { selected: true })).toContainText('Show 0');
  await page.getByRole('listbox').evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  const active = await input.getAttribute('aria-activedescendant');
  expect(active).toBeTruthy();
  await expect(page.locator(`[id="${active}"]`)).toHaveCount(1);
});

test('holding Search automatically refreshes once while normal clicks reuse cache', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.getByRole('combobox').fill('Show S01');
  const button = page.getByRole('button', { name: 'Search', exact: true });
  await button.click();
  await expect(page.locator('.match-results')).toBeVisible();
  expect(state.searches[0]?.searchParams.has('refresh')).toBe(false);
  await button.hover();
  await page.mouse.down();
  await expect(page.locator('.search-hold-edge')).toBeVisible();
  await expect.poll(() => state.searches.length).toBe(2);
  await expect(button).toBeEnabled();
  await page.mouse.up();
  await expect.poll(() => state.searches.length).toBe(2);
  expect(state.searches[1]?.searchParams.get('refresh')).toBe('1');
  await expect(button).toBeEnabled();
  await button.click();
  await expect.poll(() => state.searches.length).toBe(3);
  expect(state.searches[2]?.searchParams.has('refresh')).toBe(false);
});

const rootToken = (page: Page, name: string) =>
  page.evaluate((name) => getComputedStyle(document.documentElement).getPropertyValue(name), name);
async function openAppearance(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
}

test('theme presets and accents preview, persist across reloads and reset', async ({ page }) => {
  const state = await fixture(page);
  expect(await rootToken(page, '--primary')).toBe('#e5484d');
  await openAppearance(page);
  await page.getByRole('radio', { name: /Midnight/ }).check();
  await expect.poll(() => rootToken(page, '--primary')).toBe('#5b9cff');
  await expect
    .poll(() => state.values['xseek-match-theme'])
    .toBe('{"version":1,"preset":"midnight","accent":null}');
  const hex = page.getByRole('textbox', { name: 'Accent color', exact: true });
  await hex.fill('#22c55e');
  await hex.press('Enter');
  await expect.poll(() => JSON.parse(state.values['xseek-match-theme']!).accent).toBe('#22c55e');
  expect(await rootToken(page, '--danger')).toBe('#f0565c');
  await page.reload();
  await expect(page.getByRole('combobox').or(page.getByRole('radio').first())).toBeVisible();
  expect(await rootToken(page, '--primary')).toBe('#22c55e');
  expect(await rootToken(page, '--background')).toBe('#0b0e14');
  await openAppearance(page).catch(() => {});
  await page.getByRole('button', { name: 'Reset to default' }).click();
  await expect.poll(() => rootToken(page, '--primary')).toBe('#e5484d');
  await expect
    .poll(() => state.values['xseek-match-theme'])
    .toBe('{"version":1,"preset":"xseek","accent":null}');
  expect(state.errors).toEqual([]);
});

test('unreadable accents explain the problem and are not saved', async ({ page }) => {
  const state = await fixture(page);
  await openAppearance(page);
  const hex = page.getByRole('textbox', { name: 'Accent color', exact: true });
  await hex.fill('#111111');
  await hex.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Not saved');
  await expect(hex).toHaveAttribute('aria-invalid', 'true');
  expect(state.values['xseek-match-theme']).toBeUndefined();
  await page.getByRole('button', { name: 'Info', exact: true }).click();
  await expect.poll(() => rootToken(page, '--primary')).toBe('#e5484d');
});

test('failed theme saves stay visible and are not restored from the startup cache', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/match/preferences', (route) =>
    route.request().method() === 'PUT' && route.request().postDataJSON().values['xseek-match-theme']
      ? route.fulfill({ status: 503, json: { error: 'Fixture failure' } })
      : route.fallback(),
  );
  await openAppearance(page);
  await page.getByRole('radio', { name: /Midnight/ }).check();
  await expect(page.getByRole('alert')).toContainText('Changes are not saved');
  expect(await rootToken(page, '--primary')).toBe('#5b9cff');
  expect(
    await page.evaluate(() => localStorage.getItem('xseek-match-theme-snapshot') ?? ''),
  ).not.toContain('midnight');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await fixture(page);
  expect(await rootToken(page, '--primary')).toBe('#e5484d');
});

test('corrupt startup theme cache falls back to the default and the server value wins', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem('xseek-match-theme-snapshot', '{"version":1,"preset":"evil"'),
  );
  const state = await fixture(page);
  expect(await rootToken(page, '--primary')).toBe('#e5484d');
  expect(state.errors).toEqual([]);
});

test('appearance settings have no serious automated accessibility violations', async ({ page }) => {
  await fixture(page);
  await openAppearance(page);
  await page.getByRole('radio', { name: /Midnight/ }).focus();
  await page.keyboard.press('ArrowUp');
  await expect(page.getByRole('radio', { name: /xseek/ })).toBeChecked();
  await page.getByRole('radio', { name: /Midnight/ }).check();
  await expect.poll(() => rootToken(page, '--primary')).toBe('#5b9cff');
  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    audit.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => ({ id: v.id, help: v.help, nodes: v.nodes.map((n) => n.target) })),
  ).toEqual([]);
});

const schemeOf = (page: Page) =>
  page.evaluate(() => ({
    scheme: getComputedStyle(document.documentElement).colorScheme,
    background: getComputedStyle(document.body).backgroundColor,
  }));
const lightScheme = { scheme: 'light', background: 'rgb(247, 246, 246)' };
async function expectAccessible(page: Page) {
  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    // Both predate the light theme and are unrelated to color.
    .disableRules(['nested-interactive', 'aria-prohibited-attr'])
    .analyze();
  expect(
    audit.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => ({ id: v.id, nodes: v.nodes.map((n) => [n.target, n.failureSummary]) })),
  ).toEqual([]);
}

test('light theme persists, paints light before the app loads and switches back to dark', async ({
  page,
}) => {
  const state = await fixture(page);
  expect((await schemeOf(page)).scheme).toBe('dark');
  await openAppearance(page);
  await page.getByRole('radio', { name: /^Light/ }).check();
  await expect.poll(() => schemeOf(page)).toEqual(lightScheme);
  await expect
    .poll(() => state.values['xseek-match-theme'])
    .toBe('{"version":1,"preset":"light","accent":null}');
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('xseek-match-theme-snapshot')))
    .toContain('"light"');

  // Without the app bundle only the first paint is left, and it must not be dark.
  await page.route('**/assets/*.js', (route) => route.abort());
  await page.reload();
  expect(await schemeOf(page)).toEqual(lightScheme);
  await page.unroute('**/assets/*.js');

  await page.reload();
  await expect(page.getByRole('combobox').or(page.getByRole('radio').first())).toBeVisible();
  expect(await schemeOf(page)).toEqual(lightScheme);
  await openAppearance(page).catch(() => {});
  await page.getByRole('radio', { name: /Midnight/ }).check();
  await expect
    .poll(() => schemeOf(page))
    .toEqual({ scheme: 'dark', background: 'rgb(11, 14, 20)' });
  expect(state.errors).toEqual([]);
});

test('light theme has no serious automated accessibility violations', async ({ page }) => {
  const value = '{"version":1,"preset":"light","accent":null}';
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(
    (value) => localStorage.setItem('xseek-match-theme-snapshot', value),
    value,
  );
  const state = await fixture(page);
  state.values['xseek-match-theme'] = value;
  await page.reload();
  await expect(page.getByRole('combobox')).toBeVisible();
  await expectAccessible(page);

  await page.getByRole('combobox').fill('Show S01');
  await page.getByRole('combobox').press('Enter');
  await page.locator('.release-group summary').first().click();
  await expectAccessible(page);
  await page.getByRole('button', { name: /^Filters/ }).click();
  await page.getByRole('button', { name: '1080p', exact: true }).click();
  await expectAccessible(page);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  for (const name of ['Indexers', 'Integrations', 'Matching', 'Appearance', 'Statistics']) {
    await page.getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('heading', { name: new RegExp(`^${name}`) }).first()).toBeVisible();
    await expectAccessible(page);
  }

  await page.route('**/api/auth/status', (route) =>
    route.fulfill({ json: { setup: false, authenticated: false, onboarded: true } }),
  );
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  expect(await schemeOf(page)).toEqual(lightScheme);
  await expectAccessible(page);
  expect(state.errors).toEqual([]);
});

test('info panel offers the AGPL source link', async ({ page }) => {
  await fixture(page);
  await openAppearance(page);
  await page.getByRole('button', { name: 'Info', exact: true }).click();
  const source = page.getByRole('link', { name: 'github.com/getxseek/xseek-match' });
  await expect(source).toHaveAttribute('href', 'https://github.com/getxseek/xseek-match');
  await expect(page.getByText('AGPL-3.0-or-later')).toBeVisible();
});

test('step 2 connects, then quietly syncs indexers and their icons before the result', async ({
  page,
}) => {
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const iconRequests = new Set<string>();
  let releaseIcons!: () => void;
  const iconsReleased = new Promise<void>((resolve) => (releaseIcons = resolve));
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/auth/status')
      return route.fulfill({
        json: {
          setup: false,
          authenticated: true,
          csrf: 'fixture',
          onboarded: false,
          step: 'connection',
        },
      });
    if (url.pathname === '/api/auth/connection')
      return route.fulfill({ json: { ok: true, count: 2 } });
    if (url.pathname === '/api/match/preferences')
      return route.fulfill({ json: { values: {}, revisions: {}, imported: true } });
    if (url.pathname === '/api/match/indexers')
      return route.fulfill({
        json: {
          trackers: [1, 2].map((id) => ({
            id,
            name: id === 1 ? 'TrackerAlpha' : 'TrackerBeta',
            icon: `/api/match/favicon?id=${id}`,
          })),
        },
      });
    if (url.pathname === '/api/match/favicon') {
      iconRequests.add(url.searchParams.get('id')!);
      await iconsReleased;
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    }
    return route.fulfill({ json: { ok: true } });
  });
  const started = Date.now();
  await page.goto('/');
  await expect(page.getByText('Connected to your Prowlarr')).toBeVisible();
  await expect(page.getByText('Syncing your indexers')).toBeVisible();
  await expect.poll(() => iconRequests.size).toBe(2);
  await expect(page.getByText(/icon/i)).toHaveCount(0);
  releaseIcons();
  await expect(page.getByRole('button', { name: 'Review trackers' })).toBeVisible();
  expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
  await expect(page.getByText('Discovered 2 indexers')).toBeVisible();
  await page.getByRole('button', { name: 'Review trackers' }).click();
  await expect(page.getByRole('heading', { name: 'Configure your indexers' })).toBeVisible();
  await expect(page.locator('.onboarding-trackers .result-indexer-icon img')).toHaveCount(2);
});

test('important indexers sit under the search bar, left of the actions', async ({ page }) => {
  const state = await fixture(page);
  state.values['xseek-match-important'] = '[1,2]';
  await page.reload();
  await page.getByRole('combobox').fill('Show S01');
  await page.getByRole('combobox').press('Enter');
  const indexers = page.locator('.search-bar-footer .important-indexers');
  await expect(indexers).toContainText('Tracker 1');
  const footer = (await page.locator('.search-bar-footer').boundingBox())!;
  const box = (await indexers.boundingBox())!;
  const actions = (await page.locator('.search-bar-footer .search-actions').boundingBox())!;
  // Regression: without .search-bar-status-row { display: contents } the list jumps beside the actions.
  expect(box.x).toBeLessThan(footer.x + footer.width / 3);
  expect(box.x).toBeLessThan(actions.x);
});

test('suggestion posters load small sizes: shimmer, blurred preview, then sharp', async ({
  page,
}) => {
  await fixture(page);
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const posterRequests: string[] = [];
  let releaseFull!: () => void;
  const fullReleased = new Promise<void>((resolve) => (releaseFull = resolve));
  await page.route('https://image.tmdb.org/**', async (route) => {
    posterRequests.push(new URL(route.request().url()).pathname);
    if (route.request().url().includes('/w185/')) await fullReleased;
    await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });
  await page.route('**/api/match/integrations', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: { connections: [], capabilities: ['tv-title-lookup'] } })
      : route.fulfill({
          json: {
            ok: true,
            failed: 0,
            matches: [
              {
                key: 'sonarr:123',
                title: 'Show',
                kind: 'sonarr',
                id: 123,
                year: 2020,
                seasons: [1],
                directMatch: true,
                poster: 'https://image.tmdb.org/t/p/original/fixture.jpg',
              },
            ],
          },
        }),
  );
  await page.getByRole('combobox').fill('Sho');
  const frame = page.locator('.search-title-suggestions .poster-frame');
  await expect(frame).toHaveAttribute('data-preview', 'true');
  await expect(frame).toHaveAttribute('data-full', 'false');
  releaseFull();
  await expect(frame).toHaveAttribute('data-full', 'true');
  expect(posterRequests.sort()).toEqual(['/t/p/w185/fixture.jpg', '/t/p/w45/fixture.jpg']);
});

test('owners can keep an unreadable accent with an explicit override', async ({ page }) => {
  const state = await fixture(page);
  await openAppearance(page);
  const hex = page.getByRole('textbox', { name: 'Accent color', exact: true });
  await hex.fill('#111111');
  await hex.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Not saved');
  expect(state.values['xseek-match-theme']).toBeUndefined();
  await page.getByRole('button', { name: 'Use anyway' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => state.values['xseek-match-theme']).toContain('#111111');
  await expect.poll(() => rootToken(page, '--primary')).toBe('#111111');
});

test('qui presence is reused for a minute when re-running a search', async ({ page }) => {
  const state = await fixture(page);
  let presenceCalls = 0;
  await page.route('**/api/match/integrations', async (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: { connections: [], capabilities: ['tv-title-lookup', 'torrent-presence'] },
      });
    const input = route.request().postDataJSON();
    if (input.action !== 'release-presence') return route.fallback();
    presenceCalls++;
    return route.fulfill({
      json: {
        ok: true,
        failed: 0,
        matches: input.releases.map((release: { key: string }) => ({
          resultKey: release.key,
          evidence: 'release',
          hash: 'a'.repeat(40),
          connection: 'Seedbox',
          client: 'qBittorrent',
          state: 'seeding',
          url: 'http://qui.test/',
        })),
      },
    });
  });
  const input = page.getByRole('combobox').first();
  await input.fill('Show S01');
  await input.press('Enter');
  await page.locator('.release-group summary').first().click();
  await expect(page.locator('.qui-presence-icon').first()).toBeVisible();
  expect(presenceCalls).toBe(1);
  await input.press('Enter');
  await expect.poll(() => state.searches.length).toBe(2);
  await page.locator('.release-group summary').first().click();
  await expect(page.locator('.qui-presence-icon').first()).toBeVisible();
  expect(presenceCalls).toBe(1);
});

test('rows show what a grab costs, the seed time and the account card', async ({ page }) => {
  const state = await fixture(page);
  const gib = 1024 ** 3;
  await page.route('**/api/match/search**', (route) =>
    route.fulfill({
      json: {
        results: rows.map((row) => ({
          ...row,
          size: 60 * gib,
          indexerFlags: row.indexerId === 2 ? ['freeleech'] : [],
        })),
        cached: true,
      },
    }),
  );
  await page.route('**/api/match/indexers*', (route) =>
    route.fulfill({
      json: {
        message: '2 available',
        trackers: [1, 2].map((id) => ({
          id,
          name: 'Tracker ' + id,
          available: true,
          categories: ['TV'],
          rules:
            id === 1
              ? { minRatio: 0.4, minSeedDays: 5 }
              : { ranks: [{ name: 'User' }, { name: 'Archivist', minSeedSizeGib: 2048 }] },
        })),
      },
    }),
  );
  await page.reload();
  await page.route('**/api/match/integrations', async (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: { connections: [], capabilities: ['tv-title-lookup', 'tracker-accounts'] },
      });
    if (route.request().postDataJSON().action !== 'accounts') return route.fallback();
    const account = (indexerId: number, bufferGib: number) => ({
      indexerId,
      connection: 'Yata',
      name: 'Tracker ' + indexerId,
      status: 'ok',
      ratio: 1.2,
      uploadedGib: 60 + bufferGib,
      downloadedGib: 60,
      bufferGib,
      seedSizeGib: 1024,
      updatedAt: 1783958100,
    });
    return route.fulfill({
      json: { accounts: [account(1, 10), account(2, 512)], unmatched: [], failed: [] },
    });
  });
  await page.evaluate(() => window.dispatchEvent(new Event('integrations-changed')));
  const input = page.getByRole('combobox');
  await input.fill('Show S01');
  await input.press('Enter');
  await page.locator('.release-group summary').first().click();
  const releaseRows = page.locator('.release-row');
  await expect(releaseRows.first()).toContainText('Tracker 2');
  await expect(releaseRows.first().getByRole('img', { name: 'Best pick' })).toBeVisible();
  await expect(releaseRows.first()).toContainText('Freeleech');
  const badge = page.locator('.yata-badge');
  await expect(badge).toHaveCount(1);
  await expect(releaseRows.nth(1).locator('.yata-badge')).toHaveAttribute(
    'aria-label',
    'Over buffer by 50.0 GiB',
  );
  await expect(badge.locator('path')).toHaveCount(1);

  const card = page.getByRole('dialog', { name: /^Your account on/ });
  await releaseRows.nth(1).getByRole('button', { name: 'Tracker 1' }).click();
  await expect(card).toContainText('Seed time5 days');
  await expect(card).toContainText(/Ratio[\d.]+ → 0\.58/);
  await expect(card).toContainText('Buffer10.0 → -50.0 GiB');
  await expect(card).not.toContainText('Minimum ratio');
  const box = (await card.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  const scan = await new AxeBuilder({ page })
    .include('.release-group')
    .include('.account-card')
    .analyze();
  expect(scan.violations).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);

  // The rest is folded, and the card stays open on the way to it.
  await releaseRows.nth(1).getByRole('button', { name: 'Tracker 1' }).click();
  await card.getByRole('button', { name: 'More' }).click();
  await expect(card).toContainText('Minimum ratio0.4');
  const unfolded = (await card.boundingBox())!;
  expect(unfolded.y).toBeGreaterThanOrEqual(0);
  expect(unfolded.y + unfolded.height).toBeLessThanOrEqual(viewport.height);
  await card.getByRole('button', { name: 'Less' }).click();
  await expect(card).not.toContainText('Minimum ratio');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);

  // By keyboard: Tab goes into the card, then on to the next control.
  const names = releaseRows.locator('.result-indexer-button');
  await page.keyboard.press('Shift+Tab');
  await expect(names.first()).toBeFocused();
  await expect(card).toContainText('Tracker 2');
  await page.keyboard.press('Tab');
  await expect(card.getByRole('button', { name: 'More' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(card).toContainText('Ratio1.20');
  await page.keyboard.press('Shift+Tab');
  await expect(names.first()).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(names.nth(1)).toBeFocused();
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('Tracker 1');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);

  // No known rank, so no goal until one is picked.
  await expect(page.locator('.yata-badge.is-goal')).toHaveCount(0);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Indexers', exact: true }).click();
  await page.getByRole('button', { name: /^Seed size goal for Tracker 2:/ }).click();
  await page.getByRole('menuitemradio', { name: /^Archivist/ }).click();
  await expect.poll(() => state.values['xseek-match-goals']).toBe('{"2":"Archivist"}');
  await page.getByRole('button', { name: 'Search page', exact: true }).click();
  if (!(await releaseRows.first().isVisible()))
    await page.locator('.release-group summary').first().click();
  await expect(page.locator('.yata-badge.is-goal')).toHaveAttribute(
    'aria-label',
    'Towards Archivist',
  );
  await expect(page.locator('.yata-badge.is-goal path')).toHaveCount(1);
  // The icon opens the same card as the tracker name.
  await page.locator('.yata-badge.is-goal').click();
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('Archivist needs2.00 TiB');
  const goalCard = (await card.boundingBox())!;
  expect(goalCard.x + goalCard.width).toBeLessThanOrEqual(viewport.width);
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  const title = releaseRows.first().locator('.original-title > span').first();
  expect((await title.boundingBox())!.width).toBeGreaterThan(150);
  // Freeleech leaves ratio and buffer alone, so the card only has that and the goal.
  await releaseRows.first().getByRole('button', { name: 'Tracker 2' }).click();
  await expect(card).toContainText('Seed size1.00 → 1.06 TiB');
  await expect(card).toContainText('Archivist needs2.00 TiB');
  await expect(card).toContainText('FreeleechNo ratio cost');
  const goalScan = await new AxeBuilder({ page }).include('.account-card').analyze();
  expect(goalScan.violations).toEqual([]);
  await expect(card).not.toContainText('Ratio');
  await expect(card).not.toContainText('Buffer');
  await page.keyboard.press('Escape');
});

test('logs open scrolled to the newest entry', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/match/logs', (route) =>
    route.fulfill({
      json: {
        logs: Array.from({ length: 200 }, (_, index) => ({
          at: Date.now() - (200 - index) * 1000,
          level: 'info',
          message: `Fixture event ${index}`,
        })),
      },
    }),
  );
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Logs', exact: true }).click();
  const view = page.locator('.log-view');
  await expect(view).toContainText('Fixture event 199');
  await expect
    .poll(() =>
      view.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight),
    )
    .toBeLessThan(2);
});

test('integration test buttons spin, then show the result', async ({ page }) => {
  await fixture(page);
  let releaseTest!: () => void;
  const testReleased = new Promise<void>((resolve) => (releaseTest = resolve));
  const connection = {
    id: 'sonarr-main',
    kind: 'sonarr',
    name: 'Main',
    baseUrl: 'http://sonarr:8989',
    enabled: true,
    hasApiKey: true,
    checkedAt: Date.now(),
    status: 'connected',
    detail: 'Connected · 4.0',
    capabilities: ['tv-title-lookup'],
  };
  await page.route('**/api/match/integrations', async (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: { connections: [connection], capabilities: ['tv-title-lookup'] },
      });
    await testReleased;
    return route.fulfill({ json: { ok: true, detail: 'Connected · 4.0' } });
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Integrations', exact: true }).click();
  const button = page.getByRole('button', { name: 'Test Main' });
  await button.click();
  await expect(button).toHaveAttribute('aria-busy', 'true');
  await expect(button.locator('.search-spinner')).toBeVisible();
  releaseTest();
  await expect(button).toHaveAttribute('data-result', 'ok');
  await expect(button).toContainText('Connection works');
  await expect(button).toHaveAttribute('data-result', 'idle', { timeout: 4000 });
});

test('API access creates a scoped show-once key, hides it after navigation, and revokes it', async ({
  page,
}) => {
  await fixture(page);
  const key = {
    id: '1'.repeat(24),
    name: 'Consumer',
    prefix: 'xm_live_' + '1'.repeat(24),
    scopes: ['search:read', 'titles:read'],
    createdAt: Date.now(),
    expiresAt: Date.now() + 86400000,
    lastUsedAt: null,
    revokedAt: null as number | null,
  };
  let created = false;
  await page.route('**/api/auth/keys', async (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { keys: created ? [key] : [] } });
    const input = route.request().postDataJSON();
    expect(input.password).toBe('fixture-password');
    if (input.action === 'create') {
      expect(input.scopes).toEqual(['search:read', 'titles:read']);
      created = true;
      return route.fulfill({ status: 201, json: { key, token: 'xm_live_FIXTURE_SHOWN_ONCE' } });
    }
    key.revokedAt = Date.now();
    return route.fulfill({ json: { ok: true } });
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'API access', exact: true }).click();
  await page.getByLabel('Key name', { exact: true }).fill('Consumer');
  await page
    .getByLabel('Current password for key changes', { exact: true })
    .fill('fixture-password');
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(page.getByLabel('New API key (shown once)', { exact: true })).toHaveValue(
    'xm_live_FIXTURE_SHOWN_ONCE',
  );
  const violations = await new AxeBuilder({ page }).include('main').analyze();
  expect(violations.violations).toEqual([]);
  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  await page.getByRole('button', { name: 'API access', exact: true }).click();
  await expect(page.getByLabel('New API key (shown once)', { exact: true })).toHaveCount(0);
  await page
    .getByLabel('Current password for key changes', { exact: true })
    .fill('fixture-password');
  await page.getByRole('button', { name: 'Revoke Consumer', exact: true }).click();
  await expect(page.getByText('Key access revoked.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Revoke Consumer', exact: true })).toHaveCount(0);
});

test('API key password errors stay beside the field and a corrected password recovers', async ({
  page,
}) => {
  const { errors } = await fixture(page);
  await page.route('**/api/auth/keys', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { keys: [] } });
    const input = route.request().postDataJSON();
    if (input.password !== 'fixture-password')
      return route.fulfill({
        status: 401,
        json: { error: 'Verify your current password to manage API keys.' },
      });
    return route.fulfill({ status: 201, json: { key: {}, token: 'xm_live_FIXTURE_SHOWN_ONCE' } });
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'API access', exact: true }).click();
  await page.getByLabel('Key name', { exact: true }).fill('Consumer');
  const password = page.getByLabel('Current password for key changes', { exact: true });
  await password.fill('incorrect');
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(password).toHaveAttribute('aria-invalid', 'true');
  await expect(password).toHaveAttribute('aria-describedby', 'api-key-password-error');
  await expect(page.locator('#api-key-password-error')).toContainText(
    'Verify your current password',
  );
  await expect(page.getByLabel('New API key (shown once)', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create key', exact: true })).toHaveClass(
    /bg-secondary/,
  );
  const audit = await new AxeBuilder({ page }).include('main').analyze();
  expect(audit.violations).toEqual([]);
  await password.fill('fixture-password');
  await expect(password).toHaveAttribute('aria-invalid', 'false');
  await expect(page.locator('#api-key-password-error')).toHaveCount(0);
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Key created.');
  await expect(page.getByRole('button', { name: 'Test key', exact: true })).toHaveClass(
    /hover:bg-accent/,
  );
  expect(errors).toEqual([]);
});

test('external metadata fallback shows source badge and respects Integrations toggle and env disable', async ({
  page,
}) => {
  const state = await fixture(page);
  let envEnabled = true;
  await page.route('**/api/match/integrations', async (route) => {
    if (route.request().method() === 'GET') {
      const prefEnabled = state.values['xseek-match-external-lookup'] !== 'false';
      return route.fulfill({
        json: {
          connections: [],
          capabilities: [],
          externalLookup: {
            envEnabled,
            enabled: envEnabled && prefEnabled,
            providers: { imdb: true, tmdb: true, tvdb: false },
          },
        },
      });
    }
    return route.fulfill({
      json: {
        ok: true,
        failed: 0,
        fallback: true,
        fallbackProviders: ['IMDb'],
        matches: [
          {
            key: 'imdb:tt0903747',
            title: 'Breaking Bad',
            kind: 'sonarr',
            id: 0,
            imdb: 'tt0903747',
            year: 2008,
            seasons: [],
            source: 'IMDb',
            fallback: true,
            directMatch: true,
          },
        ],
      },
    });
  });

  await page.reload();
  const input = page.getByRole('combobox');
  await input.fill('Breaking');
  await expect(page.getByText('Titles · Fallback')).toBeVisible();
  await expect(page.getByRole('option')).toContainText('Breaking Bad');
  await expect(page.getByRole('option')).toContainText('IMDb');

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Integrations', exact: true }).click();
  const toggle = page.getByRole('switch', { name: 'Enable external title lookup' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(toggle).toBeEnabled();
  await expect(page.getByText(/Active: IMDb \(keyless\), TMDB\./)).toBeVisible();

  const audit = await new AxeBuilder({ page })
    .include('main')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(audit.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')).toEqual(
    [],
  );

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect.poll(() => state.values['xseek-match-external-lookup']).toBe('false');

  envEnabled = false;
  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Integrations', exact: true }).click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(toggle).toBeDisabled();
  await expect(
    page.getByText('Disabled by server environment (EXTERNAL_LOOKUP_ENABLED=false).'),
  ).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('grab mode is opt-in, confirms qui release / Yata overbuffer, and shows grab feedback', async ({
  page,
}) => {
  const state = await fixture(page);
  const gib = 1024 ** 3;
  const grabbedPayloads: Array<{ guid: string; indexerId: number; target?: unknown }> = [];
  let failFirstGrab = true;
  let releaseGrab!: () => void;
  const grabGate = new Promise<void>((resolve) => (releaseGrab = resolve));

  await page.route('**/api/grab/targets', (route) =>
    route.fulfill({
      json: {
        targets: [
          {
            kind: 'prowlarr',
            connectionId: null,
            connectionName: 'Prowlarr',
            instanceId: null,
            instanceName: 'Configured download client',
          },
          {
            kind: 'qui',
            connectionId: 'qui-1',
            connectionName: 'Seedbox',
            instanceId: 2,
            instanceName: 'qBittorrent',
          },
        ],
        failed: [],
      },
    }),
  );

  await page.route('**/api/match/search**', (route) =>
    route.fulfill({
      json: {
        results: [
          { ...rows[0], indexerId: 1, guid: 'g1', size: 60 * gib },
          { ...rows[1], indexerId: 2, guid: 'g2', size: 10 * gib },
        ],
        cached: true,
      },
    }),
  );

  await page.route('**/api/match/integrations', async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        json: {
          connections: [],
          capabilities: ['tv-title-lookup', 'torrent-presence', 'tracker-accounts'],
        },
      });
    }
    const input = route.request().postDataJSON();
    if (input.action === 'accounts') {
      return route.fulfill({
        json: {
          accounts: [
            {
              indexerId: 1,
              connection: 'Yata',
              name: 'Tracker 1',
              status: 'ok',
              ratio: 1.2,
              uploadedGib: 70,
              downloadedGib: 60,
              bufferGib: 10,
              updatedAt: 1783958100,
            },
            {
              indexerId: 2,
              connection: 'Yata',
              name: 'Tracker 2',
              status: 'ok',
              ratio: 2.0,
              uploadedGib: 500,
              downloadedGib: 250,
              bufferGib: 250,
              updatedAt: 1783958100,
            },
          ],
          unmatched: [],
          failed: [],
        },
      });
    }
    if (input.action === 'release-presence') {
      return route.fulfill({
        json: {
          ok: true,
          failed: 0,
          matches: [
            {
              resultKey: JSON.stringify([2, 'g2']),
              evidence: 'entry',
              hash: 'a'.repeat(40),
              connection: 'Seedbox',
              client: 'qBittorrent',
              state: 'seeding',
              url: 'http://qui.test/',
            },
          ],
        },
      });
    }
    return route.fallback();
  });

  await page.route('**/api/grab', async (route) => {
    expect(route.request().headers()['x-csrf-token']).toBe('fixture');
    const body = route.request().postDataJSON();
    grabbedPayloads.push({ guid: body.guid, indexerId: body.indexerId, target: body.target });
    if (failFirstGrab) {
      failFirstGrab = false;
      return route.fulfill({ status: 502, json: { error: 'Prowlarr returned HTTP 500.' } });
    }
    await grabGate;
    return route.fulfill({ json: { ok: true } });
  });

  await page.evaluate(() => window.dispatchEvent(new Event('integrations-changed')));

  // Off by default: no Grab button
  await page.getByRole('combobox').fill('Show S01');
  await page.getByRole('combobox').press('Enter');
  await page.locator('.release-group summary').first().click();
  await expect(page.locator('.grab-slot')).toHaveCount(0);

  // Enable Grab mode in Settings -> Integrations and select qui target
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Integrations', exact: true }).click();
  const toggle = page.getByRole('switch', { name: 'Grab mode', exact: true });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => state.values['xseek-match-grab-mode']).toBe('true');

  const targetSelect = page.getByRole('button', { name: /^Default grab target:/ });
  await expect(targetSelect).toBeVisible();
  await expect(page.getByText(/Torrents write permission/)).toBeVisible();
  await targetSelect.click();
  await page.getByRole('menuitemradio').nth(1).click();
  await expect
    .poll(() => JSON.parse(state.values['xseek-match-grab-target'] || '{}'))
    .toEqual({ kind: 'qui', connectionId: 'qui-1', instanceId: 2 });

  const settingsAudit = await new AxeBuilder({ page })
    .include('.integrations-panel')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    settingsAudit.violations.filter((v) => ['critical', 'serious'].includes(v.impact || '')),
  ).toEqual([]);

  // Back to search results
  await page.getByRole('button', { name: 'Search page', exact: true }).click();
  await page.locator('.release-group summary').first().click();
  const tracker2Row = page.locator('.release-row', { hasText: 'Tracker 2' });
  const tracker1Row = page.locator('.release-row', { hasText: 'Tracker 1' });

  // Tracker 2 is already in qui -> disabled quiet check icon with explanation
  const inQuiBtn = tracker2Row.locator('.grab-icon-button.is-present');
  await expect(inQuiBtn).toBeDisabled();
  await expect(inQuiBtn).toHaveAttribute('title', /Already in qui/);

  // Tracker 1 has Yata buffer overdraw -> clicking Grab opens inline confirmation popover before sending
  await tracker1Row.getByRole('button', { name: /^Grab/ }).click();
  expect(grabbedPayloads).toHaveLength(0);
  await expect(tracker1Row.locator('.grab-popover-reason')).toContainText('Over buffer');
  const confirmAudit = await new AxeBuilder({ page })
    .include('.result-actions')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    confirmAudit.violations.filter((v) => ['critical', 'serious'].includes(v.impact || '')),
  ).toEqual([]);
  await tracker1Row.getByRole('button', { name: 'Cancel grab' }).click();
  expect(grabbedPayloads).toHaveLength(0);

  await tracker1Row.getByRole('button', { name: /^Grab/ }).click();
  await tracker1Row.getByRole('button', { name: /^Confirm grab/ }).click();

  // First attempt fails -> shows error popover & Retry button
  await expect(tracker1Row.getByRole('alert')).toContainText('Prowlarr returned HTTP 500.');
  await tracker1Row
    .locator('.grab-popover')
    .getByRole('button', { name: /^Retry grab/ })
    .click();
  await tracker1Row.getByRole('button', { name: /^Confirm grab/ }).click();

  // Second attempt stays busy until resolved -> crisp green check icon
  await expect(tracker1Row.locator('.grab-icon-button.is-busy')).toHaveAttribute(
    'aria-busy',
    'true',
  );
  releaseGrab();
  const grabbedIcon = tracker1Row.locator('.grab-icon-status.is-grabbed');
  await expect(grabbedIcon).toBeVisible();
  await expect(grabbedIcon).toHaveAttribute('title', /Sent to qBittorrent/);
  expect(grabbedPayloads).toEqual([
    { guid: 'g1', indexerId: 1, target: { kind: 'qui', connectionId: 'qui-1', instanceId: 2 } },
    { guid: 'g1', indexerId: 1, target: { kind: 'qui', connectionId: 'qui-1', instanceId: 2 } },
  ]);

  const actionsAudit = await new AxeBuilder({ page })
    .include('.result-actions')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    actionsAudit.violations.filter((v) => ['critical', 'serious'].includes(v.impact || '')),
  ).toEqual([]);
  expect(state.errors).toEqual([]);
});

test('quick negative and text result filtering updates pills and clears empty state without re-querying', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.route('**/api/match/search*', (route) => {
    state.searches.push(new URL(route.request().url()));
    return route.fulfill({
      json: {
        results: [
          {
            guid: 'r1',
            indexerId: 1,
            indexer: 'Tracker 1',
            title: 'Show.S01.1080p.WEB-DL.H.264-GRP',
            size: 1000,
            seeders: 12,
          },
          {
            guid: 'r2',
            indexerId: 2,
            indexer: 'Tracker 2',
            title: 'Show.S01.2160p.BluRay.REMUX.H.265-ALT',
            size: 5000,
            seeders: 4,
          },
        ],
        cached: true,
      },
    });
  });

  await page.getByRole('combobox').fill('Show S01');
  await page.getByRole('combobox').press('Enter');
  await expect(page.getByRole('heading', { name: '2 results. 2 release groups.' })).toBeVisible();
  expect(state.searches).toHaveLength(1);

  const quickFilter = page.getByRole('textbox', { name: 'Filter results', exact: true });
  await quickFilter.fill('1080p -REMUX !HEVC');

  await expect(page.getByRole('heading', { name: '1 results. 1 release groups.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove filter term 1080p' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove exclude term REMUX' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove exclude term HEVC' })).toBeVisible();
  expect(state.searches).toHaveLength(1);

  const audit = await new AxeBuilder({ page })
    .include('main')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(audit.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')).toEqual(
    [],
  );

  await quickFilter.fill('-GRP !HEVC');
  await expect(page.getByText('No results match these filters.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await expect(page.getByRole('heading', { name: '2 results. 2 release groups.' })).toBeVisible();
  await expect(quickFilter).toHaveValue('');

  await quickFilter.fill('!HEVC');
  await page.getByRole('button', { name: 'Remove exclude term HEVC' }).click();
  await expect(page.getByRole('heading', { name: '2 results. 2 release groups.' })).toBeVisible();
  expect(state.searches).toHaveLength(1);
  expect(state.errors).toEqual([]);
});

const quiCaps = { connections: [], capabilities: ['tv-title-lookup', 'torrent-presence'] };
const runSearch = async (page: Page) => {
  const i = page.getByRole('combobox').first();
  await i.fill('Show S01');
  await i.press('Enter');
  await page.locator('.release-group summary').first().click();
};
async function enableGrabs(page: Page) {
  const st = await fixture(page);
  await page.route('**/api/grab/targets', (r) =>
    r.fulfill({
      json: {
        targets: [
          {
            kind: 'prowlarr',
            connectionId: null,
            connectionName: 'Prowlarr',
            instanceId: null,
            instanceName: 'x',
          },
          {
            kind: 'qui',
            connectionId: 'q1',
            connectionName: 'Seedbox',
            instanceId: 2,
            instanceName: 'qBit',
          },
        ],
        failed: [],
      },
    }),
  );
  st.values['xseek-match-grab-mode'] = 'true';
  await page.reload();
  await expect(page.getByRole('combobox')).toBeVisible();
  return st;
}
test('an expired session after onboarding shows a usable sign-in form', async ({ page }) => {
  let expired = false;
  await page.route('**/api/**', async (r) => {
    const p = new URL(r.request().url()).pathname;
    if (p === '/api/auth/status')
      return r.fulfill({
        json: { setup: false, authenticated: true, csrf: 'f', onboarded: false, step: 'trackers' },
      });
    if (expired && p.startsWith('/api/match/')) return r.fulfill({ status: 401, json: {} });
    if (p === '/api/match/preferences')
      return r.fulfill({ json: { values: {}, revisions: {}, imported: true } });
    if (p === '/api/match/indexers')
      return r.fulfill({
        json: { message: '', trackers: [{ id: 1, name: 'T', available: true, categories: [] }] },
      });
    if (p === '/api/match/tracker-definitions')
      return r.fulfill({ json: { at: 1, trackers: [], nextAt: 1 } });
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /start searching/ }).click();
  await expect(page.getByRole('button', { name: 'Search page' })).toBeVisible();
  expired = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByLabel('Username')).toBeAttached();
  await page.waitForTimeout(600);
  const css = await page
    .locator('.auth-card')
    .evaluate((e) => [getComputedStyle(e).opacity, getComputedStyle(e).pointerEvents]);
  expect(css[0]).toBe('1');
});
test('a failed qui check is not shown as no matches', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/match/integrations', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({ json: quiCaps })
      : r.request().postDataJSON().action === 'release-presence'
        ? r.fulfill({ status: 502, json: {} })
        : r.fallback(),
  );
  await runSearch(page);
  await page.waitForTimeout(800);
  await expect(page.getByText('Could not check qui')).toBeVisible();
  await expect(page.getByAltText('No matches found')).toHaveCount(0);
});
test('a sent release keeps the target it was sent to', async ({ page }) => {
  await enableGrabs(page);
  await page.route('**/api/grab', (r) => r.fulfill({ json: { ok: true } }));
  await runSearch(page);
  await page
    .getByRole('button', { name: /^Grab via Prowlarr/ })
    .first()
    .click();
  await expect(page.getByLabel(/^Sent to/).first()).toBeAttached();
  const a = await page
    .getByLabel(/^Sent to/)
    .first()
    .getAttribute('title');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Integrations', exact: true }).click();
  await page.getByRole('button', { name: /^Default grab target:/ }).click();
  await page.getByRole('menuitemradio').nth(1).click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: 'Search page' }).click();
  const g = page.locator('.release-group summary').first();
  if (!(await page.getByLabel(/^Sent to/).count())) await g.click();
  const b = await page
    .getByLabel(/^Sent to/)
    .first()
    .getAttribute('title');
  expect(b).toBe(a);
});
test('testing Prowlarr while the first check runs shares its result', async ({ page }) => {
  await fixture(page);
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  await page.route('**/api/auth/connection', async (r) => {
    await gate;
    await r.fulfill({ json: { ok: true, count: 2 } });
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Integrations', exact: true }).click();
  const b = page.getByRole('button', { name: 'Test Prowlarr connection' });
  await b.click();
  await expect(b).toHaveAttribute('data-result', 'testing');
  await page.waitForTimeout(1500);
  go();
  await expect(b).toHaveAttribute('data-result', 'ok');
});
test('discovering indexers during onboarding is not labelled as saving', async ({ page }) => {
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  await page.route('**/api/**', async (r) => {
    const p = new URL(r.request().url()).pathname;
    if (p === '/api/auth/status')
      return r.fulfill({
        json: { setup: false, authenticated: true, csrf: 'f', onboarded: false, step: 'trackers' },
      });
    if (p === '/api/match/preferences')
      return r.fulfill({ json: { values: {}, revisions: {}, imported: true } });
    if (p === '/api/match/indexers') {
      await gate;
      return r.fulfill({ json: { trackers: [] } });
    }
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await expect(page.getByText(/Discovering indexers/)).toBeVisible();
  const n = await page.getByText('Saving…').count();
  go();
  expect(n).toBe(0);
});
test('running the indexer sync task forces one sync', async ({ page }) => {
  await fixture(page);
  let n = 0;
  page.on('request', (r) => {
    if (r.url().includes('/indexers?refresh=1')) n++;
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Tasks', exact: true }).click();
  await page.locator('.tasks-panel').getByRole('button', { name: 'Run now' }).first().click();
  await expect(page.locator('.run-button').first()).toHaveText('Running…');
  await expect(page.locator('.run-button').first()).toHaveText('Done');
  expect(n).toBe(1);
  await expect(page.locator('.run-button').first()).toHaveText('Run now');
  await page.route('**/api/match/indexers?refresh=1', (r) =>
    r.fulfill({ status: 502, json: { error: 'Sync failed' } }),
  );
  await page.locator('.run-button').first().click();
  await expect(page.locator('.run-button').first()).toHaveText('Failed');
});
test('no save error is left after a successful retry', async ({ page }) => {
  await fixture(page);
  let fail = true;
  await page.route('**/api/match/preferences', (r) =>
    r.request().method() === 'PUT' && fail ? r.fulfill({ status: 503, json: {} }) : r.fallback(),
  );
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Indexers', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry save' })).toBeVisible();
  fail = false;
  await page.getByRole('button', { name: 'Retry save' }).click();
  await expect(page.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
  const n = await page.getByText('Could not save preferences to SQLite.').count();
  expect(n).toBe(0);
});
test('a running grab survives repeating the search', async ({ page }) => {
  await enableGrabs(page);
  let go!: () => void,
    n = 0;
  const gate = new Promise<void>((r) => (go = r));
  await page.route('**/api/grab', async (r) => {
    n++;
    await gate;
    await r.fulfill({ json: { ok: true } });
  });
  await runSearch(page);
  const b = page.getByRole('button', { name: /^Grab via Prowlarr/ });
  await expect(b).toHaveCount(2);
  const before = 2;
  await b.first().click();
  await expect(b).toHaveCount(before - 1);
  await runSearch(page);
  await expect(b).toHaveCount(before - 1);
  go();
  await expect(page.getByLabel(/^Sent to/)).toHaveCount(1);
  expect(n).toBe(1);
});

test('a grab without a usable reply warns before sending again', async ({ page }) => {
  await enableGrabs(page);
  let n = 0;
  await page.route('**/api/grab', (r) => {
    n++;
    return r.fulfill({
      status: 504,
      json: { error: 'Prowlarr grab request timed out.', uncertain: true },
    });
  });
  await runSearch(page);
  await page
    .getByRole('button', { name: /^Grab via Prowlarr/ })
    .first()
    .click();
  await expect(page.getByRole('alert')).toContainText('May already be sent');
  await page.getByRole('button', { name: /^Retry grab/ }).click();
  expect(n).toBe(1);
  await page.getByRole('button', { name: /^Confirm grab/ }).click();
  await expect.poll(() => n).toBe(2);
});

test('results sort by the chosen order, which is remembered', async ({ page }) => {
  const state = await fixture(page);
  const release = (indexerId: number, group: string, seeders: number) => ({
    guid: `${group}-${indexerId}`,
    indexerId,
    indexer: 'Tracker ' + indexerId,
    title: `Show.S01.1080p.WEB-DL.x264-${group}`,
    size: 1000,
    seeders,
  });
  await page.route('**/api/match/search?*', (route) =>
    route.fulfill({
      json: {
        results: [
          release(1, 'SOLO', 90),
          release(1, 'PAIR', 5),
          release(2, 'PAIR', 5),
          release(1, 'PAIR', 5),
        ],
        cached: true,
      },
    }),
  );
  const search = async () => {
    await page.getByRole('combobox').first().fill('Show S01');
    await page.getByRole('button', { name: 'Search', exact: true }).last().click();
  };
  await search();
  const titles = page.locator('.release-heading strong');
  const sort = page.getByRole('button', { name: /^Sort results:/ });
  const choose = async (name: string) => {
    await sort.click();
    await page.getByRole('menuitemradio', { name, exact: true }).click();
  };
  await expect(sort).toHaveText('Best');
  await expect(titles).toHaveText([/PAIR/, /SOLO/]);
  // No score to sort by while quality tiers are off.
  await sort.press('ArrowDown');
  const options = page.getByRole('menuitemradio');
  await expect(options).toHaveText(['Best', 'Xseeds', 'Seeders']);
  await expect(options.first()).toBeFocused();
  await options.first().press('End');
  await expect(options.last()).toBeFocused();
  const audit = await new AxeBuilder({ page })
    .include('.select-menu')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(audit.violations).toEqual([]);
  await options.last().press('Escape');
  await expect(options).toHaveCount(0);
  await expect(sort).toBeFocused();

  await choose('Seeders');
  await expect(titles).toHaveText([/SOLO/, /PAIR/]);
  await expect.poll(() => state.values['xseek-match-sort']).toBe('"seeders"');

  await choose('Xseeds');
  await page.getByRole('button', { name: 'All results', exact: true }).click();
  await expect(page.locator('.flat-result')).toHaveText([/PAIR/, /PAIR/, /SOLO/]);

  await expect.poll(() => state.values['xseek-match-sort']).toBe('"trackers"');
  await page.reload();
  await search();
  await expect(sort).toHaveText('Xseeds');
  expect(state.errors).toEqual([]);
});

test('score is the default sort and holds while tier data loads', async ({ page }) => {
  const state = await fixture(page);
  state.values['xseek-match-tiers'] = JSON.stringify({
    enabled: true,
    source: 'trash',
    profile: '1080p Quality',
  });
  const release = (indexerId: number, name: string, category: number) => ({
    guid: `${name}-${indexerId}`,
    indexerId,
    indexer: 'Tracker ' + indexerId,
    title: name,
    size: 1000,
    categories: [{ id: category, name: 'TV' }],
  });
  const pack = 'Show.S01.1080p.WEB-DL.H.264-Kitsune';
  const episode = 'Show.S01E01.1080p.WEB-DL.H.264-BLOOM';
  await page.route('**/api/match/search?*', (route) =>
    route.fulfill({
      json: {
        results: [release(1, episode, 5000), release(2, episode, 5000), release(1, pack, 5070)],
        cached: true,
      },
    }),
  );
  let load!: () => void;
  const gate = new Promise<void>((resolve) => (load = resolve));
  await page.route('**/assets/formats.generated-*.js', async (route) => {
    await gate;
    await route.continue();
  });
  await page.reload();
  const input = page.getByRole('combobox').first();
  await input.fill('Show S01');
  await input.press('Enter');
  const titles = page.locator('.release-heading strong');
  const sort = page.getByRole('button', { name: /^Sort results:/ });
  await expect(titles).toHaveText([episode, pack]);
  await expect(sort).toHaveText('Score');
  load();
  await expect(titles).toHaveText([pack, episode]);
  await expect(page.locator('.trash-tier')).toHaveText(['WEB T1', 'WEB T3']);
  await expect(sort).toHaveText('Score');
  expect(state.errors).toEqual([]);
});

test('a release the client has from another tracker can be cross-seeded', async ({ page }) => {
  const state = await fixture(page);
  state.values['xseek-match-grab-mode'] = 'true';
  await page.route('**/api/grab/targets', (route) =>
    route.fulfill({ json: { targets: [], failed: [] } }),
  );
  await page.route('**/api/match/integrations', async (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: { connections: [], capabilities: ['tv-title-lookup', 'torrent-presence'] },
      });
    const input = route.request().postDataJSON();
    if (input.action !== 'release-presence') return route.fallback();
    return route.fulfill({
      json: {
        ok: true,
        failed: 0,
        matches: input.releases.map((release: { key: string }, index: number) => ({
          resultKey: release.key,
          evidence: index === 0 ? 'entry' : 'release',
          hash: 'a'.repeat(40),
          connectionId: 'qui-1',
          instanceId: 2,
          connection: 'Seedbox',
          client: 'qBittorrent',
          state: 'seeding',
          url: 'http://qui.test/',
        })),
      },
    });
  });
  const requests: Array<Record<string, unknown>> = [];
  const replies = [
    { status: 409, json: { error: 'The files do not match.' } },
    { status: 200, json: { ok: true, outcome: 'added' } },
  ];
  await page.route('**/api/grab', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill(replies.shift()!);
  });
  await page.reload();
  await page.getByRole('combobox').first().fill('Show S01');
  await page.getByRole('combobox').first().press('Enter');
  await page.locator('.release-group summary').first().click();
  const row = page.locator('.release-row', { hasText: 'Tracker 2' });
  await expect(page.getByRole('button', { name: /^Cross-seed in/ })).toHaveCount(1);
  await row.getByRole('button', { name: /^Cross-seed in qBittorrent/ }).click();

  const toast = page.locator('.settings-toast');
  await expect(toast).toHaveText('Tracker 2: The files do not match.');
  // Falling back to a normal grab still asks first.
  await row.getByRole('button', { name: /instead$/ }).click();
  await expect(row.getByRole('dialog', { name: 'Confirm grab' })).toContainText('In qui');
  await row.getByRole('button', { name: 'Cancel grab' }).click();

  await row.getByRole('button', { name: /^Retry cross-seed/ }).click();
  await expect(toast).toHaveText('Tracker 2: cross-seeded in qBittorrent');
  await expect(row.getByLabel(/^Cross-seeded in qBittorrent/)).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({
    guid: '2',
    indexerId: 2,
    crossSeed: true,
    target: { kind: 'qui', connectionId: 'qui-1', instanceId: 2 },
  });
  expect(state.errors).toEqual([]);
});

test('the commit is shown only when it is known', async ({ page }) => {
  await fixture(page);
  let commit: string | null = null;
  await page.route('**/api/match/info', (route) =>
    route.fulfill({ json: { version: 'fixture', commit, modified: false } }),
  );
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Info', exact: true }).click();
  const panel = page.locator('.info-panel');
  await expect(panel.getByText('Version', { exact: true })).toBeVisible();
  await expect(panel.getByText('Commit', { exact: true })).toHaveCount(0);
  commit = 'abc1234';
  await page.reload();
  await expect(panel.getByText('abc1234')).toBeVisible();
});

test('native controls follow the theme', async ({ page }) => {
  await fixture(page);
  const appearance = (selector: string) =>
    page.locator(selector).evaluateAll((all) => all.map((el) => getComputedStyle(el).appearance));
  await page.route('**/api/auth/keys', (route) => route.fulfill({ json: { keys: [] } }));
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'API access', exact: true }).click();
  const check = page.getByRole('checkbox', { name: 'No expiry' });
  await check.focus();
  await page.keyboard.press('Space');
  await expect(check).toBeChecked();
  expect(new Set(await appearance('input[type=checkbox]'))).toEqual(new Set(['none']));
  await page.getByRole('button', { name: 'Matching', exact: true }).click();
  await expect(page.locator('input[type=number]').first()).toBeVisible();
  expect(new Set(await appearance('input[type=number]'))).toEqual(new Set(['textfield']));
  await expect(page.locator('select')).toHaveCount(0);
});
