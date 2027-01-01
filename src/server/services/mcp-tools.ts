import { API_LIMITS } from '../../contracts/api-v1.js';
import type { ApiOperationName } from './api-v1-operations.js';

type Json = Record<string, unknown>;

export interface McpTool {
  name: string;
  title: string;
  description: string;
  operation: ApiOperationName;
  inputSchema: Json;
  /** Drops fields a model has no use for, to save its context. */
  compact?: (data: Json, canGrab: boolean) => Json;
  /** Adds torrents to a client. `repeatable`: calling it twice changes nothing more. */
  writes?: 'once' | 'repeatable';
}

const query = {
  type: 'string',
  minLength: API_LIMITS.queryMinCharacters,
  maxLength: API_LIMITS.queryMaxCharacters,
};
const providerId = { type: 'integer', minimum: 1, maximum: 2_147_483_647 };
const limit = (fallback: number, maximum: number) => ({
  type: 'integer',
  minimum: 1,
  maximum,
  default: fallback,
});

const searchProperties = {
  query: {
    ...query,
    description: 'Title, optionally with a season or episode such as "Example Show S01E02".',
  },
  selection: {
    type: 'object',
    description:
      'A lookup_title match, for a search by ID. ids needs tvdb for TV or tmdb for movies; imdb is optional.',
    properties: {
      mediaType: { type: 'string', enum: ['tv', 'movie'] },
      ids: {
        type: 'object',
        properties: {
          tvdb: providerId,
          tmdb: providerId,
          imdb: { type: 'string', pattern: '^tt[0-9]{1,12}$' },
        },
        additionalProperties: false,
      },
      season: { type: 'integer', minimum: 0, maximum: 999, description: 'TV only.' },
      episode: {
        type: 'integer',
        minimum: 0,
        maximum: 999,
        description: 'TV only; needs season.',
      },
    },
    required: ['mediaType', 'ids'],
    additionalProperties: false,
  },
  numbering: {
    type: 'string',
    enum: ['tvdb', 'release'],
    default: 'tvdb',
    description: 'release searches the literal season and episode numbers; TV only.',
  },
  indexerIds: {
    type: 'array',
    items: providerId,
    minItems: 1,
    maxItems: API_LIMITS.selectedIndexers,
    description: 'Only search these trackers, by ID from list_indexers. Default: all.',
  },
  refresh: {
    type: 'boolean',
    default: false,
    description: 'Search the trackers again instead of using a recent cached result.',
  },
};
const releaseProperties = {
  id: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'id of the release.' },
  indexerId: { ...providerId, description: 'indexerId of the same release.' },
};

const NO_ARGUMENTS = { type: 'object', additionalProperties: false };

/** The tools offered over MCP, in listing order. Each one runs an API v1 operation. */
export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'lookup_title',
    title: 'Look up a title',
    description:
      'Find a TV show or movie by name in Sonarr and Radarr. Returns its year, aliases and the IDs search_releases accepts.',
    operation: 'titles.lookup',
    inputSchema: {
      type: 'object',
      properties: {
        query: { ...query, description: 'Title to look up, without season or quality.' },
        mediaType: { type: 'string', enum: ['tv', 'movie', 'all'] },
        limit: limit(API_LIMITS.defaultLookupResults, API_LIMITS.lookupResults),
      },
      required: ['query', 'mediaType'],
      additionalProperties: false,
    },
    compact: ({ matches }) => ({
      matches: (matches as Json[]).map(({ artwork: _artwork, ...match }) => match),
    }),
  },
  {
    name: 'search_releases',
    title: 'Search releases',
    description:
      'Search the trackers and group copies of the same release across them, most widely available first. Sizes are in bytes. evidence says why copies were grouped: hash (same torrent), release (same release by name and size), release_size_off (same name, sizes differ) or single (one copy).',
    operation: 'search.groups',
    inputSchema: {
      type: 'object',
      properties: {
        ...searchProperties,
        limit: {
          ...limit(API_LIMITS.defaultSearchGroups, API_LIMITS.searchGroups),
          description: 'Most groups to return.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    compact: ({ groups }, canGrab) => ({
      groups: (groups as Array<Json & { releases: Json[] }>).map((group) => ({
        ...group,
        releases: group.releases.map(({ id, categories: _categories, title, ...release }) => ({
          ...(canGrab ? { id } : {}),
          ...(title === group.title ? {} : { title }),
          ...release,
        })),
      })),
    }),
  },
  {
    name: 'list_indexers',
    title: 'List trackers',
    description:
      'List the trackers that can be searched, with their IDs and whether each is available right now.',
    operation: 'indexers',
    inputSchema: NO_ARGUMENTS,
  },
  {
    name: 'get_tracker_accounts',
    title: 'Get tracker accounts',
    description:
      "Read the owner's standing on each tracker from Yata: ratio, buffer, seeding size, rank and warnings. Use it to see whether a download fits the buffer.",
    operation: 'accounts',
    inputSchema: NO_ARGUMENTS,
  },
  {
    name: 'check_torrents',
    title: 'Check torrent clients',
    description:
      "Check whether releases are already in the owner's torrent clients, by infohash, by release, or both. Trackers often omit hashes, so pass releases when unsure. In a match, release is the position in the releases you sent, starting at 0.",
    operation: 'torrents.presence',
    inputSchema: {
      type: 'object',
      properties: {
        hashes: {
          type: 'array',
          items: { type: 'string', pattern: '^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$' },
          minItems: 1,
          maxItems: API_LIMITS.presenceHashes,
        },
        title: {
          type: 'string',
          maxLength: 200,
          description:
            'Show or movie name the releases share. Needed with releases; send one title per call.',
        },
        releases: {
          type: 'array',
          minItems: 1,
          maxItems: API_LIMITS.presenceReleases,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1, maxLength: 1000 },
              size: { type: 'integer', minimum: 0, description: 'Size in bytes.' },
              infoUrl: { type: 'string', maxLength: 4096 },
            },
            required: ['title', 'size'],
            additionalProperties: false,
          },
        },
      },
      dependentRequired: { releases: ['title'] },
      additionalProperties: false,
    },
  },
  {
    name: 'get_tracker_overlap',
    title: 'Get tracker overlap',
    description:
      'See how many releases pairs of trackers had in common in past searches, highest first. Counts only cover what was searched for.',
    operation: 'statistics.overlap',
    inputSchema: {
      type: 'object',
      properties: { limit: limit(API_LIMITS.defaultOverlapPairs, API_LIMITS.overlapPairs) },
      additionalProperties: false,
    },
  },
  {
    name: 'find_cross_seeds',
    title: 'Find cross-seeds',
    description:
      "Search the trackers for releases the owner could cross-seed: a torrent client already has the same release by name and size, but not from that tracker. Each result lists the clients that have it; a client's target is what cross_seed_release takes. alreadyPresent counts results the client already has from that tracker. Name and size are a strong hint, not proof: qui compares the files when cross-seeding.",
    operation: 'cross-seeds.search',
    inputSchema: {
      type: 'object',
      properties: {
        ...searchProperties,
        limit: limit(API_LIMITS.defaultCrossSeeds, API_LIMITS.crossSeeds),
      },
      required: ['query'],
      additionalProperties: false,
    },
    compact: ({ crossSeeds }, canGrab) => ({
      crossSeeds: (crossSeeds as Json[]).map(({ id, categories: _categories, ...release }) =>
        canGrab ? { id, ...release } : release,
      ),
    }),
  },
  {
    name: 'cross_seed_release',
    title: 'Cross-seed a release',
    description:
      'Add a release to a torrent client that already has its data, so it seeds without downloading again. status is added, exists (already there) or attention (added but left paused; the owner should look at it).',
    operation: 'cross-seeds',
    writes: 'repeatable',
    inputSchema: {
      type: 'object',
      properties: {
        ...releaseProperties,
        target: { type: 'string', description: 'target from find_cross_seeds.' },
      },
      required: ['id', 'indexerId', 'target'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_grab_targets',
    title: 'List grab targets',
    description:
      'List where grab_release can send a release, which target is the default, and whether the owner has Grab mode on.',
    operation: 'grabs.targets',
    inputSchema: NO_ARGUMENTS,
  },
  {
    name: 'grab_release',
    title: 'Grab a release',
    description:
      'Send a release to a torrent client to download. This usually costs download buffer on the tracker, so check check_torrents first, and get_tracker_accounts unless it is freeleech. If the result says it is uncertain, check the client before trying again.',
    operation: 'grabs',
    writes: 'once',
    inputSchema: {
      type: 'object',
      properties: {
        ...releaseProperties,
        target: {
          type: 'string',
          description: "ID from list_grab_targets. Default: the owner's own default.",
        },
      },
      required: ['id', 'indexerId'],
      additionalProperties: false,
    },
  },
];
