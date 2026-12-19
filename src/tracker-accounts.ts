/** Account standing on one tracker, as reported by Yata and joined to a Prowlarr indexer. */
export type TrackerAccount = {
  indexerId: number;
  connection: string;
  name: string;
  abbr?: string;
  status: 'ok' | 'error' | 'disabled' | 'opted_out' | 'retired' | 'unknown';
  errorKind?: string;
  group?: string;
  ratio?: number;
  uploadedGib?: number;
  downloadedGib?: number;
  bufferGib?: number;
  seeding?: number;
  seedSizeGib?: number;
  bonusPoints?: number;
  hitAndRuns?: number;
  /** Hit and runs added in the last week. Unset when Yata has no history to tell. */
  newHitAndRuns?: number;
  /** Average upload over the last two weeks. */
  uploadGibPerDay?: number;
  warnings?: number;
  updatedAt: number;
  /** The rank to build seed size for. */
  goal?: { rank: string; seedSizeGib: number };
  target?: { met: number; total: number; remaining: number };
};

import { isFreeleech, type Result } from './domain/matching/group.js';
import {
  rankStanding,
  type TrackerRank,
  type TrackerRules,
} from './domain/tracker-rules/tracker-rules.js';

export const GIB = 1024 ** 3;

/** Hostname without `www.`, a trailing dot or case, for joining Yata trackers to indexers. */
export function trackerHost(value: string): string | null {
  try {
    return new URL(value).hostname
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.$/, '');
  } catch {
    return null;
  }
}

/** Saved per tracker when the owner wants no goal there. No saved value means the next rank. */
export const NO_GOAL = 'none';

/**
 * The rank an account is building seed size for: the chosen one, or the next one up. Undefined once
 * it's big enough, or when the rank doesn't count seed size.
 */
export function seedGoal(
  account: TrackerAccount,
  rules: TrackerRules | undefined,
  choice?: string,
): TrackerAccount['goal'] {
  if (choice === NO_GOAL || account.seedSizeGib === undefined) return undefined;
  const chosen = rules?.ranks?.find((rank) => rank.name === choice);
  const rank = chosen ?? rankStanding(rules, account.group).next;
  if (!rank?.minSeedSizeGib || rank.minSeedSizeGib <= account.seedSizeGib) return undefined;
  return { rank: rank.name, seedSizeGib: rank.minSeedSizeGib };
}

/** A grab adding less than this share of what a goal still needs isn't worth pointing out. */
const MIN_GOAL_SHARE = 0.01;

type GoalProgress = { text: string; detail: string };

/** How seeding a release moves the account towards its goal, or null when it barely does. */
export function goalProgress(
  account: TrackerAccount | undefined,
  sizeBytes: number,
): GoalProgress | null {
  const goal = account?.goal;
  const seeding = account?.seedSizeGib;
  if (!goal || seeding === undefined) return null;
  const sizeGib = sizeBytes / GIB;
  const missing = goal.seedSizeGib - seeding;
  if (!(sizeGib > 0) || sizeGib < missing * MIN_GOAL_SHARE) return null;
  return {
    text:
      sizeGib >= missing
        ? `Reaches ${goal.rank} seed size`
        : `+${formatGib(sizeGib)} to ${goal.rank}`,
    detail: `Seeding ${formatGib(seeding)} of ${formatGib(goal.seedSizeGib)}`,
  };
}

/** A grab that leaves the ratio at or above this isn't worth mentioning. */
const COMFORTABLE_RATIO = 2;

export type GrabImpact = {
  bufferAfterGib?: number;
  ratioBefore?: number;
  ratioAfter?: number;
  overBuffer: boolean;
  /** The tracker's minimum ratio, when the grab would leave the account under it. */
  belowMinimum?: number;
  /** The held rank, when the grab would take the ratio from meeting what it asks to under it. */
  belowRank?: TrackerRank;
  /** The same for the next rank up. */
  belowNextRank?: TrackerRank;
  /** Days of usual upload it takes to earn the download back. */
  recoveryDays?: number;
};

/** What downloading `sizeBytes` does to this account. Freeleech and ratioless grabs cost nothing. */
export function grabImpact(
  account: TrackerAccount,
  sizeBytes: number,
  freeleech: boolean,
  rules?: TrackerRules,
): GrabImpact | null {
  if (freeleech || rules?.ratioless || !(sizeBytes > 0)) return null;
  const sizeGib = sizeBytes / GIB;
  const bufferAfterGib = account.bufferGib === undefined ? undefined : account.bufferGib - sizeGib;
  const canRate = account.uploadedGib !== undefined && account.downloadedGib !== undefined;
  const ratioAfter = canRate
    ? account.uploadedGib! / (account.downloadedGib! + sizeGib)
    : undefined;
  const minimum = rules?.minRatio;
  const { current, next } = rankStanding(rules, account.group);
  const ratioBefore = account.ratio;
  const dropsUnder = (rank: TrackerRank | undefined) =>
    rank?.minRatio !== undefined &&
    ratioBefore !== undefined &&
    ratioAfter !== undefined &&
    ratioBefore >= rank.minRatio &&
    ratioAfter < rank.minRatio
      ? rank
      : undefined;
  return {
    bufferAfterGib,
    ratioBefore,
    ratioAfter,
    overBuffer: bufferAfterGib !== undefined && bufferAfterGib < 0,
    belowMinimum:
      minimum !== undefined && ratioAfter !== undefined && ratioAfter < minimum
        ? minimum
        : undefined,
    belowRank: dropsUnder(current),
    belowNextRank: dropsUnder(next),
    recoveryDays: account.uploadGibPerDay ? sizeGib / account.uploadGibPerDay : undefined,
  };
}

export function formatGib(value: number): string {
  const sign = value < 0 ? '-' : '';
  const size = Math.abs(value);
  return size >= 1024 ? `${sign}${(size / 1024).toFixed(2)} TiB` : `${sign}${size.toFixed(1)} GiB`;
}

/** What makes a grab risky for the account, worst first. */
export function grabRisks(impact: GrabImpact | null | undefined): string[] {
  if (!impact) return [];
  return [
    impact.belowMinimum !== undefined && `Below ${impact.belowMinimum} minimum`,
    impact.overBuffer && `Over buffer by ${formatGib(-impact.bufferAfterGib!)}`,
  ].filter((risk): risk is string => !!risk);
}

/**
 * The held rank's ratio, when a grab goes under it. Not a certain demotion: the ratio is what it
 * takes to reach the rank, and some trackers never take one away.
 */
export function rankNote(impact: GrabImpact | null | undefined): string | null {
  const rank = impact?.belowRank;
  return rank ? `Below ${rank.name}'s ${rank.minRatio} ratio` : null;
}

/**
 * Hit and runs that need attention now. Most trackers never lower the count, so a total alone
 * could be years old and long served.
 */
export function hitAndRunNote(
  account: TrackerAccount | undefined,
  rules?: TrackerRules,
): string | null {
  const open = rules?.hitAndRunsAreCurrent;
  const count = (open ? account?.hitAndRuns : account?.newHitAndRuns) ?? 0;
  if (!count) return null;
  return `${count} ${open ? 'open' : 'new'} hit and run${count === 1 ? '' : 's'}`;
}

export type GrabNote = { tone: 'free' | 'danger' | 'warning' | 'muted'; text: string };

/** The one thing worth knowing about a grab before making it, or null when it costs little. */
export function grabNote(
  account: TrackerAccount | undefined,
  sizeBytes: number,
  freeleech: boolean,
  rules?: TrackerRules,
): GrabNote | null {
  if (freeleech) return { tone: 'free', text: 'Freeleech' };
  if (!account) return null;
  const impact = grabImpact(account, sizeBytes, freeleech, rules);
  const [risk] = grabRisks(impact);
  if (risk) return { tone: 'danger', text: risk };
  const rank = rankNote(impact);
  if (rank) return { tone: 'warning', text: rank };
  const hitAndRuns = hitAndRunNote(account, rules);
  if (hitAndRuns) return { tone: 'warning', text: hitAndRuns };

  const before = impact?.ratioBefore?.toFixed(2);
  const after = impact?.ratioAfter?.toFixed(2);
  if (before && after && before !== after && impact!.ratioAfter! < COMFORTABLE_RATIO) {
    return { tone: 'muted', text: `Ratio ${before} → ${after}` };
  }
  return null;
}

/**
 * How good a copy is for the account. Zero is neutral; anything below it has a drawback. The
 * score orders rows inside a release group; it never hides one.
 */
export function grabScore(
  row: Result,
  account: TrackerAccount | undefined,
  rules?: TrackerRules,
): number {
  if (!account) return 0;
  const freeleech = isFreeleech(row);
  let score = 0;
  if (freeleech) score += 2;
  const impact = grabImpact(account, row.size, freeleech, rules);
  if (grabRisks(impact).length) score -= 3;
  else if (goalProgress(account, row.size)) score += 1;
  if (rankNote(impact)) score -= 1;
  if (row.seeders === 0) score -= 3;
  if (hitAndRunNote(account, rules)) score -= 1;
  if (account.status === 'error') score -= 1;
  return score;
}

/**
 * The row to suggest in a release group: the one freeleech copy, the one that helps a goal, or the
 * only one without a drawback. Null when no row stands out.
 */
export function suggestedGrab<T extends Result>(
  rows: T[],
  accounts: Record<number, TrackerAccount>,
  rules: Record<number, TrackerRules | undefined> = {},
): { row: T; reason: string } | null {
  if (new Set(rows.map((row) => row.indexerId)).size < 2) return null;
  const [best, next] = rows
    .map((row) => ({
      row,
      score: grabScore(row, accounts[row.indexerId], rules[row.indexerId]),
    }))
    .sort((left, right) => right.score - left.score);
  if (!best || !next || best.score < 0 || next.score === best.score) return null;
  if (!accounts[best.row.indexerId]) return null;
  return {
    row: best.row,
    reason: isFreeleech(best.row)
      ? 'Freeleech'
      : best.score > 0
        ? `Helps towards ${accounts[best.row.indexerId]!.goal!.rank}`
        : 'The only copy without a drawback',
  };
}

/** "Refreshed 12 minutes ago", from the unix seconds of an account's newest stat. */
export function refreshedAgo(updatedAt: number, now = Date.now() / 1000): string {
  if (!updatedAt) return 'Not refreshed yet';
  const minutes = Math.floor((now - updatedAt) / 60);
  if (minutes < 1) return 'Refreshed just now';
  const [value, unit] =
    minutes < 60
      ? [minutes, 'minute']
      : minutes < 48 * 60
        ? [Math.floor(minutes / 60), 'hour']
        : [Math.floor(minutes / (24 * 60)), 'day'];
  return `Refreshed ${value} ${unit}${value === 1 ? '' : 's'} ago`;
}

/** Short description of a Yata refresh failure, e.g. `http_401` becomes "API returned 401". */
export function accountProblem(account: TrackerAccount): string | null {
  if (account.status !== 'error') return null;
  const status = account.errorKind?.match(/^http_(\d{3})$/)?.[1];
  if (status) return `API returned ${status}`;
  if (account.errorKind === 'timeout') return 'API timed out';
  if (account.errorKind === 'connection_error') return 'API unreachable';
  if (account.errorKind === 'no_key') return 'No API key in Yata';
  return 'Refresh failed';
}
