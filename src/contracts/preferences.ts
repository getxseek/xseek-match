import { validHistoryEntry } from '../search-history.js';
import { parseThemePreference, themeKey } from './theme.js';
/** Bounds and default for the xseek-match-cache-ttl preference: 15 minutes to one year. */
export const SEARCH_TTL_MINUTES_MIN = 15;
export const SEARCH_TTL_MINUTES_DEFAULT = 60;
export const SEARCH_TTL_MINUTES_MAX = 525_600;
export const externalLookupKey = 'xseek-match-external-lookup';

export function isExternalLookupEnvEnabled(
  env: Record<string, string | undefined> | string | undefined,
): boolean {
  const raw = typeof env === 'string' || env === undefined ? env : env.EXTERNAL_LOOKUP_ENABLED;
  return raw?.trim().toLowerCase() !== 'false';
}

export function isExternalLookupEnabled(
  preferenceValue: string | null | undefined,
  env: Record<string, string | undefined> | string | undefined,
): boolean {
  return isExternalLookupEnvEnabled(env) && preferenceValue !== 'false';
}

export const grabModeKey = 'xseek-match-grab-mode';
export const grabModeDefault = 'false';
export const grabTargetKey = 'xseek-match-grab-target';

export type GrabTargetPreference =
  { kind: 'prowlarr' } | { kind: 'qui'; connectionId: string; instanceId: number };

export const defaultGrabTarget: GrabTargetPreference = { kind: 'prowlarr' };

export function parseGrabTargetPreference(
  value: string | null | undefined,
): GrabTargetPreference | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.kind === 'prowlarr' && Object.keys(parsed).length === 1) {
      return { kind: 'prowlarr' };
    }
    if (
      parsed.kind === 'qui' &&
      Object.keys(parsed).length === 3 &&
      typeof parsed.connectionId === 'string' &&
      parsed.connectionId.trim().length > 0 &&
      parsed.connectionId.length <= 128 &&
      typeof parsed.instanceId === 'number' &&
      Number.isSafeInteger(parsed.instanceId) &&
      parsed.instanceId >= 1
    ) {
      return {
        kind: 'qui',
        connectionId: parsed.connectionId,
        instanceId: parsed.instanceId,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function grabTargetPreference(
  values: Record<string, string | undefined>,
): GrabTargetPreference {
  return parseGrabTargetPreference(values[grabTargetKey]) ?? defaultGrabTarget;
}

export function grabModeEnabled(values: Record<string, string | undefined>): boolean {
  return values[grabModeKey] === 'true';
}

export const resultSortKey = 'xseek-match-sort';
/** The first is the default. */
export const resultSorts = ['score', 'best', 'trackers', 'seeders'] as const;
export type ResultSort = (typeof resultSorts)[number];

/** The rank to build seed size for, by indexer id. */
export const goalsKey = 'xseek-match-goals';

export const preferenceKeys = [
  'xseek-match-recent-hidden',
  'xseek-match-strict-arr',
  externalLookupKey,
  'xseek-match-tiers',
  resultSortKey,
  'xseek-match-matching',
  'xseek-match-excluded-trackers',
  'xseek-match-important',
  'xseek-match-shortnames',
  'xseek-match-customnames',
  goalsKey,
  'xseek-match-history',
  'xseek-match-page',
  'xseek-match-category',
  'xseek-match-cache-ttl',
  grabModeKey,
  grabTargetKey,
  themeKey,
];
export function validatePreferences(values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    if (!preferenceKeys.includes(key) || typeof value !== 'string' || value.length > 100000)
      throw new Error('Invalid preference');
    if (!['xseek-match-page', 'xseek-match-category'].includes(key)) JSON.parse(value);
  }
  for (const [key, value] of Object.entries(values)) {
    const parsed = ['xseek-match-page', 'xseek-match-category'].includes(key)
      ? value
      : JSON.parse(value);
    const ids = (v: unknown) =>
      Array.isArray(v) && v.every((id) => Number.isSafeInteger(id) && id > 0);
    const record = (v: unknown) =>
      !!v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.entries(v).every(
        ([id, name]) => /^\d+$/.test(id) && typeof name === 'string' && name.length <= 60,
      );
    let valid = true;
    if (['xseek-match-strict-arr', externalLookupKey, grabModeKey].includes(key))
      valid = typeof parsed === 'boolean';
    if (key === resultSortKey) valid = resultSorts.includes(parsed);
    if (key === grabTargetKey) valid = parseGrabTargetPreference(value) !== null;
    if (key === 'xseek-match-tiers')
      valid =
        !!parsed &&
        typeof parsed === 'object' &&
        typeof parsed.enabled === 'boolean' &&
        ['trash', 'dictionarry'].includes(parsed.source) &&
        typeof parsed.profile === 'string' &&
        parsed.profile.length <= 60;
    if (key === 'xseek-match-page') valid = ['search', 'settings', 'history'].includes(parsed);
    if (key === 'xseek-match-category')
      valid = [
        'info',
        'indexers',
        'matching',
        'cache',
        'logs',
        'tasks',
        'account',
        'integrations',
        'statistics',
        'appearance',
      ].includes(parsed);
    if (key === 'xseek-match-excluded-trackers' || key === 'xseek-match-important')
      valid = ids(parsed);
    if (['xseek-match-customnames', 'xseek-match-shortnames', goalsKey].includes(key))
      valid = record(parsed);
    if (key === 'xseek-match-matching')
      valid =
        parsed &&
        Number.isFinite(parsed.allowedPercent) &&
        Number.isFinite(parsed.disallowedPercent) &&
        parsed.allowedPercent >= 0 &&
        parsed.allowedPercent < parsed.disallowedPercent &&
        parsed.disallowedPercent <= 100;
    if (key === 'xseek-match-recent-hidden')
      valid =
        Array.isArray(parsed) &&
        parsed.length <= 100 &&
        parsed.every((value) => typeof value === 'string' && value.length <= 1000);
    if (key === 'xseek-match-history')
      valid = Array.isArray(parsed) && parsed.length <= 30 && parsed.every(validHistoryEntry);
    if (key === themeKey) valid = parseThemePreference(value) !== null;
    if (key === 'xseek-match-cache-ttl')
      valid =
        Number.isInteger(parsed) &&
        parsed >= SEARCH_TTL_MINUTES_MIN &&
        parsed <= SEARCH_TTL_MINUTES_MAX;
    if (!valid) throw new Error('Invalid preference value');
  }
}
export function validPreference(key: string, value: unknown): value is string {
  try {
    validatePreferences({ [key]: value as string });
    return true;
  } catch {
    return false;
  }
}
