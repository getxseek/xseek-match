import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { XSEEK_VERSION } from '../../version.js';

export interface GitStatus {
  /** Null in release images: only a git checkout or an edge image knows its commit. */
  commit: string | null;
  modified: boolean;
}

export function readGitStatus(imageCommit = process.env.XSEEK_COMMIT): GitStatus {
  if (imageCommit && /^[0-9a-f]{7,40}$/.test(imageCommit)) {
    return { commit: imageCommit.slice(0, 7), modified: false };
  }
  try {
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const modified = Boolean(
      execFileSync('git', ['status', '--porcelain'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );
    return { commit, modified };
  } catch {
    return { commit: null, modified: false };
  }
}

export interface SystemInfoParams {
  git: GitStatus;
  startedAt: number;
  production: boolean;
  prowlarrBaseUrl?: string;
  prowlarrApiKey?: string;
  indexerCacheHours: number;
  indexerCachedAt: number | null;
  indexerCount: number | null;
  dataDir: string;
  encryptionAtRest?: 'enabled' | 'plaintext';
}

export function buildSystemInfo(params: SystemInfoParams) {
  let prowlarrHost: string | null = null;
  try {
    if (params.prowlarrBaseUrl) {
      prowlarrHost = new URL(params.prowlarrBaseUrl).host;
    }
  } catch {}

  return {
    version: XSEEK_VERSION,
    commit: params.git.commit,
    modified: params.git.modified,
    mode: params.production ? 'Production' : 'Development preview',
    startedAt: params.startedAt,
    uptimeSeconds: Math.floor((Date.now() - params.startedAt) / 1000),
    runtime: process.version,
    platform: `${process.platform}/${process.arch}`,
    prowlarrConfigured: Boolean(params.prowlarrBaseUrl && params.prowlarrApiKey),
    prowlarrHost,
    indexerCacheHours: params.indexerCacheHours,
    indexerCachedAt: params.indexerCachedAt,
    indexerCount: params.indexerCount,
    preferences: `SQLite · ${join(params.dataDir, 'match.sqlite')}`,
    cacheLocation: join(params.dataDir, 'match-cache'),
    authentication: 'Owner login · server-side sessions',
    encryptionAtRest: params.encryptionAtRest ?? 'plaintext',
  };
}
