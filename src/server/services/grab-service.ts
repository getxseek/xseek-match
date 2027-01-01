import {
  grabModeEnabled,
  grabTargetPreference,
  type GrabTargetPreference,
} from '../../contracts/preferences.js';
import type { IPreferencesStore } from '../storage/preferences-store.js';
import type { ActivityLog } from './activity-log.js';
import type { Integrations } from './integrations-service.js';
import type { ProwlarrService } from './prowlarr-service.js';
import { QuiGrabError, type CrossSeedOutcome } from './qui-service.js';

export interface GrabTargetInfo {
  kind: 'prowlarr' | 'qui';
  connectionId: string | null;
  connectionName: string;
  instanceId: number | null;
  instanceName: string;
}

export interface GrabRequest {
  guid: string;
  indexerId: number;
  target: GrabTargetPreference;
  /** Adds the torrent against data the client already has. Needs a qui target. */
  crossSeed?: boolean;
  title?: string | null;
}

export interface GrabServiceOptions {
  env: Record<string, string | undefined>;
  prowlarrBaseUrl?: string;
  prowlarrService: ProwlarrService;
  integrations?: Integrations;
  preferences?: Pick<IPreferencesStore, 'snapshot'>;
  logger: ActivityLog;
}

/** Sends releases to Prowlarr or qui, for the browser and API v1 alike. */
export class GrabService {
  constructor(private options: GrabServiceOptions) {}

  private preferences(): Record<string, string | undefined> {
    return this.options.preferences?.snapshot().values ?? {};
  }

  /** Grab mode, which the owner turns on in Settings. */
  enabled(): boolean {
    return grabModeEnabled(this.preferences());
  }

  defaultTarget(): GrabTargetPreference {
    return grabTargetPreference(this.preferences());
  }

  async targets(): Promise<{
    targets: GrabTargetInfo[];
    failed: Array<{ connectionId: string; connectionName: string }>;
  }> {
    const { env, integrations, prowlarrBaseUrl } = this.options;
    const targets: GrabTargetInfo[] = [];
    if (prowlarrBaseUrl && env.PROWLARR_API_KEY) {
      targets.push({
        kind: 'prowlarr',
        connectionId: null,
        connectionName: 'Prowlarr',
        instanceId: null,
        instanceName: 'Configured download client',
      });
    }
    if (!integrations) return { targets, failed: [] };
    const qui = await integrations.grabTargets();
    return { targets: [...targets, ...qui.targets], failed: qui.failed };
  }

  /** Resolves with qui's outcome for a cross-seed, and with nothing for an ordinary grab. */
  async send(request: GrabRequest, signal?: AbortSignal): Promise<CrossSeedOutcome | undefined> {
    const { logger } = this.options;
    const { crossSeed, indexerId, title } = request;
    const label = title ? `"${title}" (indexer ${indexerId})` : `release (indexer ${indexerId})`;
    try {
      const { via, outcome } = await this.deliver(request, signal);
      logger.log(
        'info',
        crossSeed ? `Cross-seed ${label} via ${via}: ${outcome}` : `Grabbed ${label} via ${via}`,
      );
      return outcome;
    } catch (error) {
      if (!signal?.aborted)
        logger.log('error', `${crossSeed ? 'Cross-seed' : 'Grab'} failed for ${label}`);
      throw error;
    }
  }

  private async deliver(
    { guid, indexerId, target, crossSeed, title }: GrabRequest,
    signal?: AbortSignal,
  ): Promise<{ via: string; outcome?: CrossSeedOutcome }> {
    const { integrations, prowlarrService } = this.options;
    if (target.kind === 'prowlarr') {
      if (crossSeed) throw new QuiGrabError(400, 'Cross-seeding needs a qui target.');
      await prowlarrService.grabRelease(guid, indexerId, signal);
      return { via: 'Prowlarr' };
    }
    if (!integrations) throw new QuiGrabError(400, 'No qui integrations are available.');

    const { connection, instanceName } = await integrations.resolveQuiTarget(
      target.connectionId,
      target.instanceId,
    );
    const payload = await prowlarrService.fetchTorrentPayload(
      guid,
      indexerId,
      signal,
      title ?? undefined,
    );
    signal?.throwIfAborted();
    const via = `qui (${connection.name} · ${instanceName})`;
    if (crossSeed)
      return {
        via,
        outcome: await integrations.crossSeedToQui(connection, target.instanceId, payload),
      };
    await integrations.grabToQui(connection, target.instanceId, payload);
    return { via };
  }
}
