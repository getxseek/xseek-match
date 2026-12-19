/** A rank members can hold, with the ratio and seed size it takes to reach it. */
export type TrackerRank = {
  name: string;
  track?: string;
  minRatio?: number;
  /** Also set when seed size is only one of the ways to reach the rank. */
  minSeedSizeGib?: number;
};

/** A tracker's ratio, seeding and hit and run rules, as recorded in Yata's tracker definitions. */
export type TrackerRules = {
  minRatio?: number;
  /** Downloads don't count against a ratio here. */
  ratioless?: boolean;
  minSeedDays?: number;
  minSeedHours?: number;
  minSeedDaysEpisode?: number;
  minSeedDaysSeason?: number;
  /** Extra hours for each GiB above `minSeedHoursOverGib`, up to `maxSeedDays`. */
  minSeedHoursPerGib?: number;
  minSeedHoursOverGib?: number;
  maxSeedDays?: number;
  /** Torrent ratio that ends the seeding requirement early. */
  seedExemptRatio?: number;
  /** The hit and run count only holds open ones, so any above zero needs attention. */
  hitAndRunsAreCurrent?: boolean;
  /** Lowest first on each track. Left out when no rank asks for a ratio or seed size. */
  ranks?: TrackerRank[];
};

export type TrackerRulesSnapshot = {
  commit: string;
  date: string;
  trackers: { hosts: string[]; rules: TrackerRules }[];
};

/** The named rank and the one after it on the same track. */
export function rankStanding(
  rules: TrackerRules | undefined,
  group: string | undefined,
): { current?: TrackerRank; next?: TrackerRank } {
  const ranks = rules?.ranks ?? [];
  const at = ranks.findIndex((rank) => rank.name.toLowerCase() === group?.toLowerCase());
  const current = ranks[at];
  if (!current) return {};
  return { current, next: ranks.slice(at + 1).find((rank) => rank.track === current.track) };
}

const GIB = 1024 ** 3;

/** A single episode's name: S01E02, or a dated one. */
const EPISODE = /(?:^|[^a-z0-9])(?:s\d{1,4}[ ._-]?e\d|(?:19|20)\d\d[ ._-]\d\d[ ._-]\d\d(?:\D|$))/i;

/** Hours a release has to be seeded for, or null when the rules don't say. Follows Yata's MinSeedTime. */
export function minSeedHours(
  rules: TrackerRules | undefined,
  title: string,
  sizeBytes: number,
): number | null {
  if (!rules) return null;
  const episode = EPISODE.test(title);
  let hours = (rules.minSeedDays ?? 0) * 24;
  if (episode && rules.minSeedDaysEpisode) hours = rules.minSeedDaysEpisode * 24;
  else if (!episode && rules.minSeedDaysSeason) hours = rules.minSeedDaysSeason * 24;
  else if (rules.minSeedHours) hours = rules.minSeedHours;
  if (!hours) return null;

  const overGib = sizeBytes / GIB - (rules.minSeedHoursOverGib ?? 0);
  if (overGib > 0) hours += overGib * (rules.minSeedHoursPerGib ?? 0);
  return rules.maxSeedDays ? Math.min(hours, rules.maxSeedDays * 24) : hours;
}

/** "3 days", or "80 hours" when a short time isn't a whole number of days. Rounds up. */
export function formatSeedTime(hours: number): string {
  const whole = Math.ceil(hours);
  const [value, unit] =
    whole % 24 && whole < 168 ? [whole, 'hour'] : [Math.ceil(whole / 24), 'day'];
  return `${value} ${unit}${value === 1 ? '' : 's'}`;
}
