import { grabModeEnabled, type GrabTargetPreference } from '../../contracts/preferences.js';
import {
  isSameOriginRequest,
  readJsonObjectBody,
  sendJson,
  setJsonNoStoreHeaders,
} from '../lib/http-utils.js';
import type { Integrations } from '../services/integrations-service.js';
import { ProwlarrGrabError } from '../services/prowlarr-service.js';
import { QuiGrabError } from '../services/qui-service.js';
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
  integrations?: Integrations;
}

export interface GrabTargetInfo {
  kind: 'prowlarr' | 'qui';
  connectionId: string | null;
  connectionName: string;
  instanceId: number | null;
  instanceName: string;
}

function parseGrabTarget(rawTarget: unknown): GrabTargetPreference | null {
  if (rawTarget === undefined) return { kind: 'prowlarr' };
  if (!rawTarget || typeof rawTarget !== 'object' || Array.isArray(rawTarget)) return null;
  const target = rawTarget as Record<string, unknown>;
  if (target.kind === 'prowlarr') {
    if (Object.entries(target).some(([key, value]) => key !== 'kind' && value !== undefined)) {
      return null;
    }
    return { kind: 'prowlarr' };
  }
  if (target.kind === 'qui') {
    if (
      Object.keys(target).some((key) => !['kind', 'connectionId', 'instanceId'].includes(key)) ||
      typeof target.connectionId !== 'string' ||
      !target.connectionId.trim() ||
      target.connectionId.length > 128 ||
      typeof target.instanceId !== 'number' ||
      !Number.isSafeInteger(target.instanceId) ||
      target.instanceId < 1
    ) {
      return null;
    }
    return {
      kind: 'qui',
      connectionId: target.connectionId,
      instanceId: target.instanceId,
    };
  }
  return null;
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

  router.use('/api/grab/targets', async (req, res) => {
    setJsonNoStoreHeaders(res);
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET required' });

    const targets: GrabTargetInfo[] = [];
    if (options.prowlarrBaseUrl && options.env.PROWLARR_API_KEY) {
      targets.push({
        kind: 'prowlarr',
        connectionId: null,
        connectionName: 'Prowlarr',
        instanceId: null,
        instanceName: 'Configured download client',
      });
    }

    let failed: Array<{ connectionId: string; connectionName: string }> = [];
    if (options.integrations) {
      const qui = await options.integrations.grabTargets();
      targets.push(...qui.targets);
      failed = qui.failed;
    }

    sendJson(res, 200, { targets, failed });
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

    const target = parseGrabTarget(input.target);
    if (!target) {
      return sendJson(res, 400, { error: 'Invalid grab target.' });
    }

    const crossSeed = input.crossSeed === true;
    if (crossSeed && target.kind !== 'qui') {
      return sendJson(res, 400, { error: 'Cross-seeding needs a qui target.' });
    }

    const title = sanitizeLogTitle(input.title);
    const label = title ? `"${title}" (indexer ${indexerId})` : `release (indexer ${indexerId})`;
    const controller = new AbortController();
    const abort = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', abort);

    try {
      if (target.kind === 'prowlarr') {
        await options.prowlarrService.grabRelease(guid, indexerId, controller.signal);
        options.logger.log('info', `Grabbed ${label} via Prowlarr`);
      } else {
        if (!options.integrations) {
          return sendJson(res, 400, { error: 'No qui integrations are available.' });
        }
        const resolved = await options.integrations.resolveQuiTarget(
          target.connectionId,
          target.instanceId,
        );
        const payload = await options.prowlarrService.fetchTorrentPayload(
          guid,
          indexerId,
          controller.signal,
          title ?? undefined,
        );
        if (crossSeed) {
          const outcome = await options.integrations.crossSeedToQui(
            resolved.connection,
            target.instanceId,
            payload,
          );
          options.logger.log(
            'info',
            `Cross-seed ${label} via qui (${resolved.connection.name} · ${resolved.instanceName}): ${outcome}`,
          );
          return sendJson(res, 200, { ok: true, outcome });
        }
        await options.integrations.grabToQui(resolved.connection, target.instanceId, payload);
        options.logger.log(
          'info',
          `Grabbed ${label} via qui (${resolved.connection.name} · ${resolved.instanceName})`,
        );
      }
      sendJson(res, 200, { ok: true });
    } catch (error) {
      if (controller.signal.aborted) return;
      options.logger.log('error', `${crossSeed ? 'Cross-seed' : 'Grab'} failed for ${label}`);
      if (error instanceof UpstreamPaused) {
        res.setHeader(
          'Retry-After',
          String(Math.max(1, Math.ceil((error.until - Date.now()) / 1000))),
        );
        sendJson(res, 429, { error: error.message });
      } else if (error instanceof ProwlarrGrabError || error instanceof QuiGrabError) {
        sendJson(res, error.status, {
          error: error.message,
          ...(error.uncertain ? { uncertain: true } : {}),
        });
      } else {
        sendJson(res, 502, { error: 'Could not grab the release.' });
      }
    } finally {
      res.off('close', abort);
    }
  });
}
