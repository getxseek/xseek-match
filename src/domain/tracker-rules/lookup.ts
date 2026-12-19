import { trackerHost } from '../../tracker-accounts.js';
import { trackerRulesSnapshot } from './rules.generated.js';
import type { TrackerRules } from './tracker-rules.js';

const rulesByHost = new Map(
  trackerRulesSnapshot.trackers.flatMap(({ hosts, rules }) =>
    hosts.map((host): [string, TrackerRules] => [host, rules]),
  ),
);

/** Bundled rules for a tracker's site, or undefined when Yata has none for it. */
export function rulesForSite(url: string | null | undefined): TrackerRules | undefined {
  const host = url ? trackerHost(url) : null;
  return host ? rulesByHost.get(host) : undefined;
}
