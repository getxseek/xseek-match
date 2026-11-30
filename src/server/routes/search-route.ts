import { grabModeEnabled } from '../../contracts/preferences.js';
import {
  isSameOriginRequest,
  readJsonObjectBody,
  sendJson,
  setJsonNoStoreHeaders,
} from '../lib/http-utils.js';
import { ProwlarrGrabError } from '../services/prowlarr-service.js';
import {
  SearchFailure,
  SearchService,
  type SearchServiceOptions,
} from '../services/search-service.js';
import { UpstreamPaused } from '../services/upstream-policy.js';
import type { IPreferencesStore } from '../storage/preferences-store.js';
import type { Router } from './router.js';

export interface SearchRouteOptions extends SearchServiceOptions {
  preferences?: IPreferencesStore;
}

function sanitizeLogTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned ? cleaned.slice(0, 120) : null;
}

export function registerSearchRoute(
  router: Router,
  options: SearchRouteOptions,
  service = new SearchService(options),
): void {
  router.use('/api/match/search', async (req, res) => {
    setJsonNoStoreHeaders(res);
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET required' });
    const controller = new AbortController();
    const abort = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', abort);
    try {
      const params = new URL(req.url ?? '', 'http://localhost').searchParams;
      const result = await service.search(params, controller.signal);
      sendJson(res, 200, {
        results: result.results,
        cached: result.cached,
        note: result.note,
        cacheWarning: result.cacheWarning,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof SearchFailure) {
        if (error.retryAfterSeconds) res.setHeader('Retry-After', String(error.retryAfterSeconds));
        sendJson(res, error.status, { error: error.message });
      } else sendJson(res, 502, { error: 'Could not complete the search.' });
    } finally {
      res.off('close', abort);
    }
  });

  router.use('/api/grab', async (req, res) => {
    setJsonNoStoreHeaders(res);
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST required' });
    if (!isSameOriginRequest(req, options.env)) {
      return sendJson(res, 403, { error: 'Forbidden origin' });
    }
    if (!grabModeEnabled(options.preferences?.snapshot().values ?? {})) {
      return sendJson(res, 403, { error: 'Grab mode is disabled.' });
    }

    let input: Record<string, unknown>;
    try {
      input = await readJsonObjectBody(req, 16_384);
    } catch (error) {
      return sendJson(res, 400, {
        error: error instanceof Error ? error.message : 'Invalid JSON request.',
      });
    }

    const guid = input.guid;
    const indexerId = input.indexerId;
    if (
      typeof guid !== 'string' ||
      !guid.trim() ||
      guid.length > 4096 ||
      typeof indexerId !== 'number' ||
      !Number.isSafeInteger(indexerId) ||
      indexerId < 1
    ) {
      return sendJson(res, 400, {
        error: 'Valid guid and positive integer indexerId are required.',
      });
    }

    const title = sanitizeLogTitle(input.title);
    const label = title ? `"${title}" (indexer ${indexerId})` : `release (indexer ${indexerId})`;
    const controller = new AbortController();
    const abort = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', abort);

    try {
      await options.prowlarrService.grabRelease(guid, indexerId, controller.signal);
      options.logger.log('info', `Grabbed ${label} via Prowlarr`);
      sendJson(res, 200, { ok: true });
    } catch (error) {
      if (controller.signal.aborted) return;
      options.logger.log('error', `Grab failed for ${label}`);
      if (error instanceof UpstreamPaused) {
        res.setHeader(
          'Retry-After',
          String(Math.max(1, Math.ceil((error.until - Date.now()) / 1000))),
        );
        sendJson(res, 429, { error: error.message });
      } else if (error instanceof ProwlarrGrabError) {
        sendJson(res, error.status, { error: error.message });
      } else {
        sendJson(res, 502, { error: 'Could not grab the release.' });
      }
    } finally {
      res.off('close', abort);
    }
  });
}
