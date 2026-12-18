#!/usr/bin/env node
// Regenerates src/domain/trash/dictionarry.generated.ts and dictionarry-profiles.generated.ts
// from the Dictionarry database (MIT): its release-group tier formats and each profile's scores.
// Usage: node scripts/update-dictionarry-formats.mjs [path-to-database-checkout] [path-to-schema-checkout]
// Without paths it clones https://github.com/Dictionarry-Hub/database and /schema into a temp folder.
// The database is a list of SQL operations on top of the schema; they are replayed into SQLite.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATABASE = 'https://github.com/Dictionarry-Hub/database.git';
const SCHEMA = 'https://github.com/Dictionarry-Hub/schema.git';
const OUT = new URL('../src/domain/trash/dictionarry.generated.ts', import.meta.url);
const PROFILES_OUT = new URL(
  '../src/domain/trash/dictionarry-profiles.generated.ts',
  import.meta.url,
);

/** Release-group tiers and bans; other formats score codecs, audio and the like. */
const KEEP = /\bTier\s+\d+$|^Banned\b/i;

/** Arr API values, as Profilarr sends them. */
const SOURCES = {
  radarr: { dvd: 5, television: 6, web_dl: 7, webrip: 8, bluray: 9 },
  sonarr: { television: 1, web_dl: 3, webrip: 4, dvd: 5, bluray: 6, bluray_raw: 7 },
};
const MODIFIERS = { brdisk: 4, remux: 5 };
const RELEASE_TYPES = { single_episode: 1, multi_episode: 2, season_pack: 3 };

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

let [databaseCheckout, schemaCheckout] = process.argv.slice(2);
let cleanup;
if (!databaseCheckout || !schemaCheckout) {
  const dir = mkdtempSync(join(tmpdir(), 'dictionarry-'));
  cleanup = () => rmSync(dir, { recursive: true, force: true });
  databaseCheckout = join(dir, 'database');
  schemaCheckout = join(dir, 'schema');
  git(['clone', '--quiet', '--depth', '1', DATABASE, databaseCheckout]);
  git(['clone', '--quiet', '--depth', '1', SCHEMA, schemaCheckout]);
}

function replay(db, folder) {
  const files = readdirSync(join(folder, 'ops'))
    .filter((file) => file.endsWith('.sql'))
    .sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10));
  for (const file of files) {
    try {
      db.exec(`begin;\n${readFileSync(join(folder, 'ops', file), 'utf8')}\n;commit;`);
    } catch (error) {
      throw new Error(`${file}: ${error.message}`);
    }
  }
}

try {
  const commit = git(['rev-parse', 'HEAD'], databaseCheckout);
  const date = git(['log', '-1', '--format=%cs'], databaseCheckout);

  const db = new DatabaseSync(':memory:');
  // Ops lean on cascades: a deleted condition takes its pattern with it.
  db.exec('pragma foreign_keys = on');
  replay(db, schemaCheckout);
  replay(db, databaseCheckout);

  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const valueOf = (table, column, format, condition) =>
    db
      .prepare(
        `select ${column} as value from ${table} where custom_format_name = ? and condition_name = ?`,
      )
      .get(format, condition)?.value;

  const profiles = {};
  const used = new Set();
  for (const { name } of all('select name from quality_profiles order by name')) {
    const scores = { radarr: {}, sonarr: {} };
    const rows = all(
      'select custom_format_name as format, arr_type as app, score from quality_profile_custom_formats where quality_profile_name = ?',
      name,
    );
    // A score for one app overrides the shared `all` score.
    const shared = (row) => (row.app === 'all' ? 0 : 1);
    rows.sort((left, right) => shared(left) - shared(right));
    for (const app of ['radarr', 'sonarr']) {
      for (const row of rows)
        if ((row.app === 'all' || row.app === app) && KEEP.test(row.format))
          scores[app][row.format] = row.score;
      for (const [format, score] of Object.entries(scores[app]))
        if (score === 0) delete scores[app][format];
        else used.add(format);
    }
    profiles[name] = scores;
  }

  const formats = { radarr: {}, sonarr: {} };
  for (const format of [...used].sort()) {
    const conditions = all(
      'select name, type, arr_type as app, negate, required from custom_format_conditions where custom_format_name = ? order by name',
      format,
    );
    for (const app of ['radarr', 'sonarr']) {
      const specs = [];
      for (const condition of conditions) {
        if (condition.app !== 'all' && condition.app !== app) continue;
        let kind;
        let value;
        switch (condition.type) {
          case 'release_group':
          case 'release_title': {
            kind = condition.type === 'release_group' ? 'group' : 'title';
            const regex = valueOf(
              'condition_patterns',
              'regular_expression_name',
              format,
              condition.name,
            );
            value = db
              .prepare('select pattern from regular_expressions where name = ?')
              .get(regex)?.pattern;
            try {
              new RegExp(value, 'i');
            } catch (error) {
              throw new Error(`${format}: ${condition.name}: ${error.message}`);
            }
            break;
          }
          case 'source':
            kind = 'source';
            value =
              SOURCES[app][valueOf('condition_sources', 'source', format, condition.name)] ?? 0;
            break;
          case 'resolution':
            kind = 'resolution';
            value = Number.parseInt(
              valueOf('condition_resolutions', 'resolution', format, condition.name),
              10,
            );
            break;
          case 'quality_modifier':
            if (app === 'sonarr') continue;
            kind = 'modifier';
            value =
              MODIFIERS[
                valueOf('condition_quality_modifiers', 'quality_modifier', format, condition.name)
              ];
            break;
          case 'release_type':
            if (app === 'radarr') continue;
            kind = 'releaseType';
            value =
              RELEASE_TYPES[
                valueOf('condition_release_types', 'release_type', format, condition.name)
              ];
            break;
          default:
            throw new Error(`${format}: unsupported ${condition.type} condition ${condition.name}`);
        }
        if (value === undefined || value === null || Number.isNaN(value))
          throw new Error(`${format}: ${condition.name}: no value`);
        specs.push({
          kind,
          value,
          ...(condition.negate ? { negate: true } : {}),
          ...(condition.required ? { required: true } : {}),
        });
      }
      if (specs.length) formats[app][format] = specs;
    }
  }

  const snapshot = { commit, date, formats, profiles };
  writeFileSync(
    OUT,
    `// Generated by scripts/update-dictionarry-formats.mjs from the Dictionarry database (MIT). Do not edit.
import type { DictionarrySnapshot } from './dictionarry.js';

export const dictionarrySnapshot: DictionarrySnapshot = ${JSON.stringify(snapshot)};
`,
  );
  writeFileSync(
    PROFILES_OUT,
    `// Generated by scripts/update-dictionarry-formats.mjs. Do not edit.
export const dictionarryProfiles = ${JSON.stringify(Object.keys(profiles))} as const;
`,
  );
  execFileSync('npx', ['prettier', '--write', OUT.pathname, PROFILES_OUT.pathname], {
    stdio: 'inherit',
  });
  console.log(
    `Dictionarry ${commit.slice(0, 7)} (${date}): ${used.size} formats, ${Object.keys(profiles).length} profiles`,
  );
} finally {
  cleanup?.();
}
