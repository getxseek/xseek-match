import { validateBaseUrl } from '../lib/safe-url.js';
import type { ConnectionRecord as Connection } from '../storage/integrations-store.js';
import { pinnedRequest, ReplyLost } from './pinned-http.js';
import { OriginPauses } from './upstream-policy.js';

type ConnectionTarget = Pick<Connection, 'baseUrl' | 'apiKey'> & { kind?: Connection['kind'] };

const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
const REQUEST_TIMEOUT_MS = 15_000;
const PAUSED_MESSAGE = 'Service requested a pause. Retry shortly.';
const UNEXPECTED_RESPONSE_MESSAGE = 'Unexpected response. Check the service type and base URL.';

const pauses = new OriginPauses();

function requestHeaders(
  connection: ConnectionTarget,
  payload?: string | Buffer,
  contentType = 'application/json',
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(connection.kind === 'yata'
      ? { Authorization: `Bearer ${connection.apiKey}` }
      : { 'X-Api-Key': connection.apiKey }),
    Accept: 'application/json',
  };
  if (payload !== undefined) {
    headers['Content-Type'] = contentType;
    headers['Content-Length'] = String(
      typeof payload === 'string' ? Buffer.byteLength(payload) : payload.byteLength,
    );
  }
  return headers;
}

export class ConnectionHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'ConnectionHttpError';
  }
}

/** Operator-facing message for a non-200 status; upstream bodies are never echoed. */
function statusFailureMessage(statusCode: number): string {
  if (statusCode === 429) return PAUSED_MESSAGE;
  if (statusCode === 401 || statusCode === 403) {
    return 'API key rejected. Check the key and any reverse-proxy authentication.';
  }
  if (statusCode >= 300 && statusCode < 400) {
    return 'Connection redirected. Use the final service URL.';
  }
  return 'Service returned an error. Check the base URL and URL base.';
}

/** GETs (or POSTs `body` as JSON to) a Sonarr, Radarr, qui or Yata API path and parses the JSON reply. */
export async function requestConnection(
  connection: ConnectionTarget,
  path: string,
  body?: unknown,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<unknown> {
  const url = new URL(validateBaseUrl(connection.baseUrl) + path);
  if (pauses.isPaused(url.origin)) throw new Error(PAUSED_MESSAGE);

  const payload = body === undefined ? undefined : JSON.stringify(body);
  const response = await pinnedRequest(url, {
    method: payload ? 'POST' : 'GET',
    headers: requestHeaders(connection, payload),
    payload,
    maxBytes,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });

  if (response.statusCode !== 200) {
    if (response.statusCode === 429) {
      pauses.pause(url.origin, String(response.headers['retry-after'] || '') || null);
    }
    throw new Error(statusFailureMessage(response.statusCode));
  }
  try {
    return JSON.parse(response.body.toString('utf8'));
  } catch {
    throw new Error(UNEXPECTED_RESPONSE_MESSAGE);
  }
}

/** POSTs a `multipart/form-data` payload to a connection API path through pinned transport. */
export async function postConnectionForm(
  connection: ConnectionTarget,
  path: string,
  form: FormData,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<void> {
  const url = new URL(validateBaseUrl(connection.baseUrl) + path);
  if (pauses.isPaused(url.origin)) throw new ConnectionHttpError(429, PAUSED_MESSAGE);

  const encoded = new Response(form);
  const contentType = encoded.headers.get('content-type');
  if (!contentType) throw new Error('Could not encode multipart form payload.');
  const payload = Buffer.from(await encoded.arrayBuffer());

  const response = await pinnedRequest(url, {
    method: 'POST',
    headers: requestHeaders(connection, payload, contentType),
    payload,
    maxBytes,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });

  if (response.statusCode >= 200 && response.statusCode < 300) return;
  if (response.statusCode === 429) {
    pauses.pause(url.origin, String(response.headers['retry-after'] || '') || null);
    throw new ConnectionHttpError(429, PAUSED_MESSAGE);
  }
  if (response.statusCode === 401 || response.statusCode === 403) {
    throw new ConnectionHttpError(
      response.statusCode,
      `qui rejected the request (HTTP ${response.statusCode}). Check that the qui API key has Torrents write permission.`,
    );
  }
  if (response.statusCode >= 300 && response.statusCode < 400) {
    throw new ConnectionHttpError(
      response.statusCode,
      'Connection redirected. Use the final service URL.',
    );
  }
  throw new ConnectionHttpError(
    response.statusCode,
    `Service returned HTTP ${response.statusCode}.`,
  );
}

/**
 * POSTs JSON whose effect must not be repeated blindly: the status is kept in the error, and
 * `ReplyLost` passes through so the caller can say the request may have gone through.
 */
export async function postConnectionJson(
  connection: ConnectionTarget,
  path: string,
  body: unknown,
  { maxBytes, timeoutMs }: { maxBytes: number; timeoutMs: number },
): Promise<unknown> {
  const url = new URL(validateBaseUrl(connection.baseUrl) + path);
  if (pauses.isPaused(url.origin)) throw new ConnectionHttpError(429, PAUSED_MESSAGE);
  const payload = JSON.stringify(body);
  const response = await pinnedRequest(url, {
    method: 'POST',
    headers: requestHeaders(connection, payload),
    payload,
    maxBytes,
    timeoutMs,
  });
  if (response.statusCode === 429) {
    pauses.pause(url.origin, String(response.headers['retry-after'] || '') || null);
  }
  if (response.statusCode !== 200) {
    throw new ConnectionHttpError(response.statusCode, statusFailureMessage(response.statusCode));
  }
  try {
    return JSON.parse(response.body.toString('utf8'));
  } catch {
    throw new ReplyLost(UNEXPECTED_RESPONSE_MESSAGE);
  }
}

function describeQuiInstances(data: unknown): string {
  const isInstanceList =
    Array.isArray(data) &&
    data.every((row) => row && Number.isInteger(row.id) && typeof row.name === 'string');
  if (!isInstanceList) throw new Error(UNEXPECTED_RESPONSE_MESSAGE);
  return `Connected · ${data.length} client ${data.length === 1 ? 'instance' : 'instances'}`;
}

function describeYataSummary(data: any): string {
  if (!data || typeof data.totals !== 'object' || !Array.isArray(data.trackers)) {
    throw new Error(UNEXPECTED_RESPONSE_MESSAGE);
  }
  const count = data.trackers.length;
  return `Connected · ${count} ${count === 1 ? 'tracker' : 'trackers'}`;
}

function describeArrStatus(data: any, kind: Connection['kind']): string {
  const isExpectedApp =
    data &&
    typeof data.version === 'string' &&
    typeof data.appName === 'string' &&
    data.appName.toLowerCase() === kind;
  if (!isExpectedApp) throw new Error(UNEXPECTED_RESPONSE_MESSAGE);
  return `Connected · ${data.version.replace(/[^\w.+-]/g, '').slice(0, 40)}`;
}

/** Confirms the URL and key reach the expected service and returns a short status line. */
export async function probeConnection(
  connection: Pick<Connection, 'kind' | 'baseUrl' | 'apiKey'>,
): Promise<string> {
  if (connection.kind === 'qui') {
    return describeQuiInstances(await requestConnection(connection, '/api/instances'));
  }
  if (connection.kind === 'yata') {
    return describeYataSummary(await requestConnection(connection, '/api/summary'));
  }
  const status = await requestConnection(connection, '/api/v3/system/status');
  return describeArrStatus(status, connection.kind);
}
