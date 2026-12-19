/**
 * Dictionarry release-group tiers. Each Dictionarry quality profile scores the same
 * tier formats differently, so the ranking needs a profile. There are no anime tiers.
 * The data lives in dictionarry.generated.ts (scripts/update-dictionarry-formats.mjs).
 */
import type { TrashFormat, TrashSnapshot, TrashSpec } from './trash-tiers.js';

type App = 'radarr' | 'sonarr';
export type DictionarrySnapshot = {
  commit: string;
  date: string;
  formats: Record<App, Record<string, TrashSpec[]>>;
  /** Profile → app → format → score. */
  profiles: Record<string, Record<App, Record<string, number>>>;
};

export const DEFAULT_DICTIONARRY_PROFILE = '1080p Quality';

/** One profile in the shape rankRelease takes; anime uses the same formats. */
export function dictionarryTiers(snapshot: DictionarrySnapshot, profile: string): TrashSnapshot {
  const scores = snapshot.profiles[profile] ?? snapshot.profiles[DEFAULT_DICTIONARRY_PROFILE]!;
  const formats = (app: App): TrashFormat[] =>
    Object.entries(scores[app]).flatMap(([name, score]) => {
      const specs = snapshot.formats[app][name];
      return specs ? [{ name, score, specs }] : [];
    });
  const radarr = formats('radarr');
  const sonarr = formats('sonarr');
  return {
    name: `Dictionarry ${snapshot.profiles[profile] ? profile : DEFAULT_DICTIONARRY_PROFILE}`,
    commit: snapshot.commit,
    date: snapshot.date,
    radarr: { standard: radarr, anime: radarr },
    sonarr: { standard: sonarr, anime: sonarr },
  };
}
