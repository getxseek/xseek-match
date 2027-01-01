import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { API_LIMITS } from '../../contracts/api-v1.js';
import { readJsonObjectBody, sendJson } from '../lib/http-utils.js';
import type { ActivityLog } from '../services/activity-log.js';
import type { ApiKeys } from '../services/api-key-service.js';
import {
  toApiFailure,
  type ApiOperationName,
  type ApiOperations,
} from '../services/api-v1-operations.js';
import { SearchFailure } from '../services/search-service.js';
import type { Router } from './router.js';

const JSON_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i;

export interface MachineRouteOptions {
  keys: ApiKeys;
  logger: ActivityLog;
  operations: ApiOperations;
  enabled: boolean;
}

/** Machine clients present a bearer key here; browser sessions never apply. */
export function isMachinePath(path: string): boolean {
  return path === '/mcp' || path === '/api/v1' || path.startsWith('/api/v1/');
}

export function rejectBrowserOrigin(req: IncomingMessage): void {
  if (req.headers.origin || req.headers['sec-fetch-site'] === 'cross-site')
    throw new SearchFailure(
      403,
      'browser_origin_not_supported',
      'Cross-origin browser API clients are not supported.',
    );
}

/** Aborts when the caller disconnects before the response is finished. */
export function disconnectSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

export async function readApiBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!JSON_CONTENT_TYPE.test(req.headers['content-type'] ?? ''))
    throw new SearchFailure(
      415,
      'unsupported_media_type',
      'Content-Type must be application/json.',
    );
  try {
    return await readJsonObjectBody(req, API_LIMITS.bodyBytes);
  } catch (error) {
    if (error instanceof Error && error.message === 'Request too large.')
      throw new SearchFailure(413, 'body_too_large', 'Request body exceeds 16 KiB.');
    throw new SearchFailure(400, 'invalid_request', 'Expected a JSON object.');
  }
}

/** Query parameters of a GET operation. Numbers arrive as text. */
function readQuery(url: URL): Record<string, unknown> {
  return Object.fromEntries(
    [...url.searchParams].map(([name, value]) => [
      name,
      /^\d{1,9}$/.test(value) ? Number(value) : value,
    ]),
  );
}

const ROUTES: Readonly<Record<string, { method: 'GET' | 'POST'; operation: ApiOperationName }>> = {
  '/api/v1/capabilities': { method: 'GET', operation: 'capabilities' },
  '/api/v1/me': { method: 'GET', operation: 'me' },
  '/api/v1/indexers': { method: 'GET', operation: 'indexers' },
  '/api/v1/titles/lookup': { method: 'POST', operation: 'titles.lookup' },
  '/api/v1/search': { method: 'POST', operation: 'search' },
  '/api/v1/search/groups': { method: 'POST', operation: 'search.groups' },
  '/api/v1/accounts': { method: 'GET', operation: 'accounts' },
  '/api/v1/torrents/presence': { method: 'POST', operation: 'torrents.presence' },
  '/api/v1/statistics/overlap': { method: 'GET', operation: 'statistics.overlap' },
  '/api/v1/cross-seeds/search': { method: 'POST', operation: 'cross-seeds.search' },
  '/api/v1/cross-seeds': { method: 'POST', operation: 'cross-seeds' },
  '/api/v1/grabs/targets': { method: 'GET', operation: 'grabs.targets' },
  '/api/v1/grabs': { method: 'POST', operation: 'grabs' },
};

export function registerApiV1Routes(router: Router, options: MachineRouteOptions): void {
  const handler = (path: string) => async (req: IncomingMessage, res: ServerResponse) => {
    const requestId = randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const started = Date.now();
    let keyId = 'unauthenticated';
    let reasonCode = 'ok';
    res.once('finish', () =>
      options.logger.log(
        'info',
        `API ${requestId} key=${keyId} operation=${ROUTES[path] ? path : 'unknown'} status=${res.statusCode} reason=${reasonCode} durationMs=${Date.now() - started}`,
      ),
    );
    const fail = (error: SearchFailure) => {
      reasonCode = error.code;
      if (error.status === 401) res.setHeader('WWW-Authenticate', 'Bearer realm="match-api-v1"');
      if (error.retryAfterSeconds) res.setHeader('Retry-After', String(error.retryAfterSeconds));
      sendJson(res, error.status, {
        error: {
          code: error.code,
          message: error.message,
          requestId,
          ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
        },
      });
    };
    const signal = disconnectSignal(res);
    try {
      if (!options.enabled) throw new SearchFailure(503, 'api_disabled', 'API v1 is disabled.');
      const key = options.keys.authenticate(req.headers.authorization);
      if (!key) throw new SearchFailure(401, 'unauthorized', 'A valid bearer API key is required.');
      keyId = key.id;
      const retry = options.keys.consumeRequestBudget(key.id);
      if (retry)
        throw new SearchFailure(
          429,
          'rate_limited',
          'Request budget exceeded. Retry shortly.',
          retry,
        );
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = url.pathname === '/' || url.pathname === path ? ROUTES[path] : undefined;
      if (!route) throw new SearchFailure(404, 'not_found', 'Unknown API route.');
      if (req.method !== route.method) {
        res.setHeader('Allow', route.method);
        throw new SearchFailure(405, 'method_not_allowed', `${route.method} required.`);
      }
      options.operations.requireScope(key, route.operation);
      rejectBrowserOrigin(req);
      const input = route.method === 'POST' ? await readApiBody(req) : readQuery(url);
      const { data, meta } = await options.operations.run(route.operation, { key, input, signal });
      if (!signal.aborted) sendJson(res, 200, { data, meta: { requestId, ...meta } });
    } catch (error) {
      if (res.destroyed || signal.aborted) return;
      fail(toApiFailure(error));
    }
  };
  // Connect-style dev servers match by prefix, so longer paths are registered first.
  for (const path of Object.keys(ROUTES).sort((left, right) => right.length - left.length))
    router.use(path, handler(path));
  router.use('/api/v1', handler('/api/v1'));
}
