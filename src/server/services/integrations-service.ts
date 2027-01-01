import { join } from 'node:path';
import {
  externalLookupKey,
  isExternalLookupEnabled,
  isExternalLookupEnvEnabled,
} from '../../contracts/preferences.js';
import { connectionFromInput } from '../lib/connection-input.js';
import type { AtRestCipher } from '../lib/crypto-at-rest.js';
import type { Indexer } from '../lib/prowlarr-results.js';
import {
  IntegrationsStore,
  toPublicConnection,
  type ConnectionRecord as Connection,
  type PublicConnectionRecord as PublicConnection,
} from '../storage/integrations-store.js';
import type { IPreferencesStore } from '../storage/preferences-store.js';
import { probeConnection, requestConnection } from './connection-client.js';
import { ExternalLookupService } from './external-lookup.js';
import {
  addTorrent,
  QuiFeatures,
  QuiGrabError,
  validateHashes,
  validateReleases,
  crossSeedTorrent,
  type CrossSeedOutcome,
  type QuiGrabTarget,
  type QuiRelease,
  type QuiTorrentPayload,
} from './qui-service.js';
import { SonarrAliases } from './sonarr-aliases.js';
import { parseLookupRequest, TitleLookup, type LookupTarget } from './title-lookup.js';
import type { UpstreamPolicy } from './upstream-policy.js';
import { YataAccounts } from './yata-service.js';

type Input = Record<string, unknown>;

export interface IntegrationsOptions {
  /** Encrypts stored API keys; plaintext when absent. */
  cipher?: AtRestCipher | null;
  env?: Record<string, string | undefined>;
  preferences?: Pick<IPreferencesStore, 'snapshot'>;
  upstream?: UpstreamPolicy;
  externalLookup?: ExternalLookupService;
}

export interface ExternalLookupStatus {
  envEnabled: boolean;
  enabled: boolean;
  providers: {
    imdb: boolean;
    tmdb: boolean;
    tvdb: boolean;
  };
}

const MAX_LOOKUP_INSTANCES = 8;
const CONNECTION_FIELDS = ['kind', 'name', 'baseUrl', 'apiKey', 'enabled'] as const;

function requireConnectionId(input: Input): string {
  if (typeof input.id !== 'string') throw new Error('Choose a connection.');
  return input.id;
}

function servesTarget(connection: PublicConnection, target: LookupTarget): boolean {
  const tv = connection.capabilities.includes('tv-title-lookup');
  const movie = connection.capabilities.includes('movie-title-lookup');
  if (target === 'sonarr') return tv;
  if (target === 'radarr') return movie;
  return tv || movie;
}

/** Sonarr, Radarr, qui and Yata connections: CRUD, probing, title lookup, qui presence and Yata accounts. */
export class Integrations {
  private store: IntegrationsStore;
  private env: Record<string, string | undefined>;
  private preferences?: Pick<IPreferencesStore, 'snapshot'>;
  private external: ExternalLookupService;
  private qui = new QuiFeatures(requestConnection);
  private yata = new YataAccounts(requestConnection);
  private aliases = new SonarrAliases(() => this.titles.invalidate());
  private titles: TitleLookup;
  private operations = new Set<Promise<unknown>>();
  private closing = false;

  private readonly actions: Record<string, (input: Input) => Promise<unknown> | unknown> = {
    lookup: (input) => this.lookupTitle(input),
    presence: (input) => this.qui.presence(this.quiConnections(), validateHashes(input.hashes)),
    'release-presence': (input) => this.releasePresence(input),
    accounts: () => this.trackerAccounts(),
    delete: (input) => this.deleteConnection(input),
    enabled: (input) => this.setEnabled(input),
    save: (input) => this.saveConnection(input),
    test: (input) => this.testConnection(input),
  };

  constructor(
    dataDir: string,
    private probe = probeConnection,
    private indexers: () => Promise<Pick<Indexer, 'id' | 'origin'>[]> = async () => [],
    options: IntegrationsOptions = {},
  ) {
    this.store = new IntegrationsStore(join(dataDir, 'match.sqlite'), options.cipher ?? null);
    this.env = options.env ?? {};
    this.preferences = options.preferences;
    this.external =
      options.externalLookup ??
      new ExternalLookupService({ env: this.env, upstream: options.upstream });
    this.titles = new TitleLookup(this.aliases, this.external);
  }

  externalLookupStatus(): ExternalLookupStatus {
    const envEnabled = isExternalLookupEnvEnabled(this.env);
    const prefValue = this.preferences?.snapshot().values[externalLookupKey];
    return {
      envEnabled,
      enabled: isExternalLookupEnabled(prefValue, this.env),
      providers: this.external.configuredProviders(),
    };
  }

  list(): PublicConnection[] {
    return this.store.list();
  }

  /** Runs one action from the integrations API; shutdown waits for every running action. */
  execute(input: Input): Promise<unknown> {
    if (this.closing) return Promise.reject(new Error('Service is shutting down.'));
    const action = this.actions[String(input.action)];
    if (!action) return Promise.reject(new Error('Unknown action.'));

    const pending = Promise.resolve().then(() => action(input));
    this.operations.add(pending);
    void pending.finally(() => this.operations.delete(pending)).catch(() => {});
    return pending;
  }

  async warmAliases(): Promise<void> {
    const aliasSources = this.enabledConnections().filter((connection) =>
      connection.capabilities.includes('library-aliases'),
    );
    await Promise.all(aliasSources.map((connection) => this.aliases.load(this.get(connection.id))));
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([...this.operations, this.aliases.settled(), this.titles.settled()]);
    await Promise.all([this.qui.close(), this.yata.close()]);
    this.store.close();
  }

  private clearCaches(): void {
    this.qui.clear();
    this.yata.clear();
  }

  private get(id: string): Connection {
    return this.store.get(id);
  }

  private enabledConnections(): PublicConnection[] {
    return this.list().filter((connection) => connection.enabled);
  }

  private quiConnections(): Connection[] {
    return this.enabledConnections()
      .filter((connection) => connection.kind === 'qui')
      .map((connection) => this.get(connection.id));
  }

  async grabTargets(): Promise<{
    targets: QuiGrabTarget[];
    failed: Array<{ connectionId: string; connectionName: string }>;
  }> {
    return this.qui.listTargets(this.quiConnections());
  }

  async resolveQuiTarget(
    connectionId: string,
    instanceId: number,
  ): Promise<{ connection: Connection; instanceName: string }> {
    const enabled = this.enabledConnections().find(
      (row) => row.id === connectionId && row.kind === 'qui',
    );
    if (!enabled) {
      throw new QuiGrabError(400, 'Selected qui connection is missing or disabled.');
    }
    const connection = this.get(connectionId);
    let targets: QuiGrabTarget[];
    try {
      const listing = await this.qui.listTargets([connection]);
      if (listing.failed.length) {
        throw new QuiGrabError(502, `Could not query instances on qui "${connection.name}".`);
      }
      targets = listing.targets;
    } catch (error) {
      if (error instanceof QuiGrabError) throw error;
      throw new QuiGrabError(502, `Could not query instances on qui "${connection.name}".`);
    }
    const match = targets.find((target) => target.instanceId === instanceId);
    if (!match) {
      throw new QuiGrabError(400, 'Selected qui client instance is missing or disabled.');
    }
    return { connection, instanceName: match.instanceName };
  }

  async grabToQui(
    connection: Connection,
    instanceId: number,
    payload: QuiTorrentPayload,
  ): Promise<{ ok: true }> {
    return addTorrent(connection, instanceId, payload);
  }

  async crossSeedToQui(
    connection: Connection,
    instanceId: number,
    payload: QuiTorrentPayload,
  ): Promise<CrossSeedOutcome> {
    return crossSeedTorrent(connection, instanceId, payload);
  }

  /** Torrents in qui that match these releases by tracker page, or by name and size. */
  findInQui(releases: QuiRelease[], title: string) {
    return this.qui.releasePresence(this.quiConnections(), releases, title);
  }

  private async trackerAccounts() {
    const connections = this.enabledConnections()
      .filter((connection) => connection.kind === 'yata')
      .map((connection) => ({ ...this.get(connection.id), kind: 'yata' as const }));
    if (!connections.length) return { accounts: [], unmatched: [], failed: [] };
    return this.yata.accounts(connections, await this.indexers());
  }

  private lookupTitle(input: Input) {
    const { title, target } = parseLookupRequest(input);
    const connections = this.enabledConnections()
      .filter((connection) => servesTarget(connection, target))
      .slice(0, MAX_LOOKUP_INSTANCES)
      .map((connection) => this.get(connection.id));
    const allowExternal = input.externalFallback !== false && this.externalLookupStatus().enabled;
    return this.titles.lookup(title, target, connections, { allowExternal });
  }

  private releasePresence(input: Input) {
    if (typeof input.title !== 'string' || input.title.length > 200) {
      throw new Error('Invalid search title');
    }
    return this.qui.releasePresence(
      this.quiConnections(),
      validateReleases(input.releases),
      input.title,
    );
  }

  private deleteConnection(input: Input) {
    this.clearCaches();
    const id = requireConnectionId(input);
    this.get(id);
    this.store.delete(id);
    return { ok: true };
  }

  private setEnabled(input: Input) {
    this.clearCaches();
    if (typeof input.id !== 'string' || typeof input.enabled !== 'boolean') {
      throw new Error('Invalid enabled state.');
    }
    this.get(input.id);
    this.store.updateEnabled(input.id, input.enabled);
    return { ok: true };
  }

  private async probeOrThrow(connection: Connection, onFailure?: () => void): Promise<string> {
    try {
      return await this.probe(connection);
    } catch (error) {
      onFailure?.();
      throw new Error(error instanceof Error ? error.message : 'Could not connect.');
    }
  }

  private async saveConnection(input: Input) {
    this.clearCaches();
    const connection = this.connectionFrom(input);
    const detail = await this.probeOrThrow(connection);
    const saved: Connection = { ...connection, checkedAt: Date.now(), status: 'connected', detail };
    this.store.save(saved);
    return { ok: true, connection: toPublicConnection(saved) };
  }

  /**
   * Probes a draft connection. When only an id is given (re-testing a saved connection),
   * the outcome is also recorded as that connection's status.
   */
  private async testConnection(input: Input) {
    const connection = this.connectionFrom(input);
    const isSavedProbe =
      typeof input.id === 'string' && CONNECTION_FIELDS.every((key) => input[key] === undefined);
    const recordFailure = () =>
      this.store.updateStatus(connection.id, Date.now(), 'failed', 'Connection failed');

    const detail = await this.probeOrThrow(connection, isSavedProbe ? recordFailure : undefined);
    if (isSavedProbe) this.store.updateStatus(connection.id, Date.now(), 'connected', detail);
    return { ok: true, detail };
  }

  private connectionFrom(input: Input): Connection {
    const existing = typeof input.id === 'string' ? this.get(input.id) : undefined;
    return connectionFromInput(input, existing);
  }
}
