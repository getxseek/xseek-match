import { useEffect, useMemo, useState } from 'react';
import { ArrowDownWideNarrow, ChevronDown, ExternalLink, Layers } from 'lucide-react';
import {
  sizeConsistency,
  type MatchingConfig,
  type Result,
  type ResultGroup,
  isFreeleech,
} from '../../../domain/matching/group';
import { sortCards, trackerCoverage } from '../../../domain/matching/result-sort';
import {
  resultSortKey,
  resultSorts,
  validPreference,
  type ResultSort,
} from '../../../contracts/preferences';
import { preferences } from '../settings/common/preferences';
import { parseReleaseName } from '../../../parser/parse-release-name';
import { quiResultKey } from '../../../qui-result';
import type { SearchMode } from '../../../search-history';
import type { TrackerRules } from '../../../domain/tracker-rules/tracker-rules';
import { accountProblem, grabScore, suggestedGrab } from '../../../tracker-accounts';
import { Button } from '../../components/ui/button';
import {
  ActiveFilterPills,
  QuickFilterInput,
  type ActiveFilterPill,
} from '../search/search-filters';
import { BestPick, TrackerName, YataBadge, type TrackerAccounts } from './accounts';
import { QuiSearchStatus, QuiTorrentContext, type Presence, type PresenceState } from './qui';
import {
  GrabButton,
  grabRowKey,
  IndexerIcon,
  LazyReleaseDetails,
  MatchEvidence,
  ReleaseGroupWatermark,
  SizeConsistency,
  type GrabRowState,
} from './result-presenters';
import { TrashBadge, type TrashRanks } from './trash';
import type { TrashRank } from '../../../domain/trash/trash-tiers';

function formatGigabytes(bytes: number): string {
  return bytes > 0 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : 'Unknown size';
}

function formatSizeDeviationPercent(size: number, referenceSize: number): string {
  const percent = ((size - referenceSize) / referenceSize) * 100;
  return `${percent > 0 ? '+' : ''}${percent.toFixed(1)}%`;
}

type TrackerSummary = {
  id: number;
  name: string;
  icon?: string;
  rules?: TrackerRules;
};

type ReleaseRowItemProps = {
  row: Result;
  trackerIcon?: string;
  displayName: string;
  isOutlier: boolean;
  referenceSize: number | null;
  quiPresence: Record<string, Presence[]>;
  account?: TrackerAccounts[number];
  rules?: TrackerRules;
  suggestion?: string;
  grabModeEnabled?: boolean;
  grabState?: GrabRowState;
  grabTargetLabel?: string;
  grabTargetKind?: 'prowlarr' | 'qui';
  onGrab?: (row: Result) => void;
  trashRank?: TrashRank | null;
};

function ReleaseRowItem({
  row,
  trackerIcon,
  displayName,
  isOutlier,
  referenceSize,
  quiPresence,
  account,
  rules,
  suggestion,
  grabModeEnabled,
  grabState,
  grabTargetLabel,
  grabTargetKind,
  onGrab,
  trashRank,
}: ReleaseRowItemProps) {
  const deviationPercent =
    isOutlier && referenceSize ? formatSizeDeviationPercent(row.size, referenceSize) : null;

  // A torrent the client already has is part of the seed size.
  const alreadyInQui = (quiPresence[quiResultKey(row)] ?? []).some(
    (match) => match.evidence === 'entry',
  );

  return (
    <div className="release-row">
      <TrackerName
        row={row}
        name={displayName}
        icon={trackerIcon}
        account={alreadyInQui && account ? { ...account, goal: undefined } : account}
        rules={rules}
      />

      <span className="original-title">
        <span>{row.title}</span>
        <span className="release-indicators">
          {trashRank && <TrashBadge rank={trashRank} />}
          {suggestion && <BestPick reason={suggestion} />}
          {!alreadyInQui && (
            <YataBadge row={row} name={displayName} account={account} rules={rules} />
          )}
          <QuiTorrentContext rows={[row]} matches={quiPresence} trackerOnly />
        </span>
      </span>

      <span
        className={isOutlier ? 'size-outlier' : ''}
        title={
          deviationPercent
            ? `${deviationPercent.replace(/^\+/, '')} from majority median`
            : undefined
        }
      >
        {formatGigabytes(row.size)}
        {deviationPercent && <small>△ {deviationPercent}</small>}
        {isFreeleech(row) && <small className="freeleech-note">Freeleech</small>}
      </span>

      <span>{row.seeders ?? '—'} seeds</span>

      <span className="result-actions">
        {grabModeEnabled && onGrab && (
          <GrabButton
            row={row}
            displayName={displayName}
            quiMatches={quiPresence[quiResultKey(row)] || []}
            account={account}
            rules={rules}
            state={grabState}
            targetLabel={grabTargetLabel}
            targetKind={grabTargetKind}
            onGrab={onGrab}
          />
        )}
        {row.infoUrl && /^https?:\/\//i.test(row.infoUrl) ? (
          <a
            href={row.infoUrl}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${row.indexer} result`}
          >
            <ExternalLink size={15} />
          </a>
        ) : (
          !grabModeEnabled && <span>—</span>
        )}
      </span>
    </div>
  );
}

type DisplayGroup = {
  representative: ResultGroup['representative'] | null;
  rows: Result[];
  evidence: ResultGroup['evidence'];
};

type ReleaseGroupCardProps = {
  group: DisplayGroup;
  flat: boolean;
  trackers: TrackerSummary[];
  important: number[];
  excluded: number[];
  shortName: (id: number, name: string) => string;
  customNames: Record<number, string>;
  quiPresence: Record<string, Presence[]>;
  matching: MatchingConfig;
  accounts: TrackerAccounts;
  grabModeEnabled?: boolean;
  grabStates?: Record<string, GrabRowState>;
  grabTargetLabel?: string;
  grabTargetKind?: 'prowlarr' | 'qui';
  onGrab?: (row: Result) => void;
  trashRank?: TrashRank | null;
};

function ReleaseGroupCard({
  group,
  flat,
  trackers,
  important,
  excluded,
  shortName,
  customNames,
  quiPresence,
  matching,
  accounts,
  grabModeEnabled,
  grabStates,
  grabTargetLabel,
  grabTargetKind,
  onGrab,
  trashRank,
}: ReleaseGroupCardProps) {
  const primaryRow = group.rows[0]!;
  const trackerCount = new Set(group.rows.map((row) => row.indexerId)).size;
  const consistency = sizeConsistency(group.rows, matching.allowedPercent / 100);
  const releaseGroup = (group.representative ?? parseReleaseName(primaryRow.title)).group;

  const importantTrackers = trackers
    .filter((tracker) => important.includes(tracker.id))
    .sort((left, right) => {
      const leftPresent = Number(group.rows.some((row) => row.indexerId === left.id));
      const rightPresent = Number(group.rows.some((row) => row.indexerId === right.id));
      return rightPresent - leftPresent || left.name.localeCompare(right.name);
    });

  const rules = Object.fromEntries(trackers.map((tracker) => [tracker.id, tracker.rules]));
  const rowScore = (row: Result) => grabScore(row, accounts[row.indexerId], rules[row.indexerId]);
  const sortedRows = [...group.rows].sort(
    (left, right) =>
      Number(important.includes(right.indexerId)) - Number(important.includes(left.indexerId)) ||
      rowScore(right) - rowScore(left) ||
      left.indexer.localeCompare(right.indexer),
  );
  const suggestion = suggestedGrab(group.rows, accounts, rules);

  return (
    <LazyReleaseDetails flat={flat} className="release-group">
      <summary>
        {releaseGroup && <ReleaseGroupWatermark name={releaseGroup} />}
        <div className="release-title">
          <div className="release-heading">
            <strong>{primaryRow.title}</strong>
          </div>
          <div>
            <span
              className={`tracker-coverage ${trackerCount > 1 ? 'shared' : ''}`}
              role="img"
              title={`${trackerCount} ${trackerCount === 1 ? 'tracker' : 'trackers'}`}
              aria-label={`${trackerCount} ${trackerCount === 1 ? 'tracker' : 'trackers'}`}
            >
              <Layers size={14} strokeWidth={1.6} />
              <span>{trackerCount}</span>
            </span>
            <span>{formatGigabytes(primaryRow.size)}</span>
            {!flat && trashRank && <TrashBadge rank={trashRank} />}
            {importantTrackers.map((tracker) => {
              const isPresent = group.rows.some((row) => row.indexerId === tracker.id);
              const account = accounts[tracker.id];
              const problem = account && accountProblem(account);
              const statusNote = isPresent
                ? 'found in this group'
                : excluded.includes(tracker.id)
                  ? 'disabled'
                  : `not in returned results${problem ? ` · Yata: ${problem}` : ''}`;

              return (
                <span
                  key={tracker.id}
                  className={`important-result ${isPresent ? 'present' : 'absent'}`}
                  title={`${tracker.name}: ${statusNote}`}
                >
                  <IndexerIcon src={tracker.icon} />
                  {shortName(tracker.id, tracker.name)}
                </span>
              );
            })}
            <QuiTorrentContext rows={group.rows} matches={quiPresence} />
            <MatchEvidence evidence={group.evidence} rows={group.rows} />
            <SizeConsistency rows={group.rows} allowed={matching.allowedPercent} />
          </div>
        </div>
        <ChevronDown size={17} />
      </summary>

      <div className="release-rows">
        {sortedRows.map((row) => (
          <ReleaseRowItem
            key={`${row.indexerId}:${row.guid}`}
            row={row}
            trackerIcon={trackers.find((tracker) => tracker.id === row.indexerId)?.icon}
            displayName={customNames[row.indexerId] || row.indexer}
            isOutlier={consistency.outliers.includes(row)}
            referenceSize={consistency.reference}
            quiPresence={quiPresence}
            account={accounts[row.indexerId]}
            rules={rules[row.indexerId]}
            suggestion={suggestion?.row === row ? suggestion.reason : undefined}
            grabModeEnabled={grabModeEnabled}
            grabState={grabStates?.[grabRowKey(row)]}
            grabTargetLabel={grabTargetLabel}
            grabTargetKind={grabTargetKind}
            onGrab={onGrab}
            trashRank={flat ? trashRank : undefined}
          />
        ))}
      </div>
    </LazyReleaseDetails>
  );
}

const SORT_LABELS: Record<ResultSort, string> = {
  best: 'Best',
  score: 'Score',
  trackers: 'Xseeds',
  seeders: 'Seeders',
};

function readResultSort(): ResultSort {
  const stored = preferences.getItem(resultSortKey);
  return stored !== null && validPreference(resultSortKey, stored)
    ? JSON.parse(stored)
    : resultSorts[0];
}

function useResultSort(): ResultSort {
  const [sort, setSort] = useState(readResultSort);
  useEffect(() => {
    const sync = () => setSort(readResultSort());
    sync();
    window.addEventListener('preferences-changed', sync);
    return () => window.removeEventListener('preferences-changed', sync);
  }, []);
  return sort;
}

function ResultSortSelect({ sort, hasScores }: { sort: ResultSort; hasScores: boolean }) {
  return (
    <label className="result-sort">
      <ArrowDownWideNarrow size={13} aria-hidden="true" />
      <select
        aria-label="Sort results"
        value={sort}
        onChange={(event) =>
          void preferences.setItem(resultSortKey, JSON.stringify(event.target.value))
        }
      >
        {resultSorts
          .filter((option) => option !== 'score' || hasScores)
          .map((option) => (
            <option key={option} value={option}>
              {SORT_LABELS[option]}
            </option>
          ))}
      </select>
      <ChevronDown size={12} aria-hidden="true" />
    </label>
  );
}

type ResultsViewProps = {
  results: Result[] | null;
  visibleResults: Result[];
  groups: ResultGroup[];
  mode: string;
  setMode: (value: string) => void;
  availability: { trackers: TrackerSummary[] };
  important: number[];
  excluded: number[];
  shortName: (id: number, name: string) => string;
  customNames: Record<number, string>;
  quiPresence: Record<string, Presence[]>;
  quiState: PresenceState;
  quiOnly: boolean;
  onToggleQui: () => void;
  allowedResults: Result[];
  matching: MatchingConfig;
  trashRanks: TrashRanks | null;
  /** True while the ranks are still loading, so the sort menu does not change under the user. */
  tiersEnabled: boolean;
  lastSearch: { mode: SearchMode } | null;
  accounts: TrackerAccounts;
  grabModeEnabled?: boolean;
  grabStates?: Record<string, GrabRowState>;
  grabTargetLabel?: string;
  grabTargetKind?: 'prowlarr' | 'qui';
  onGrab?: (row: Result) => void;
  textFilter: string;
  onTextFilterChange: (updater: string | ((prev: string) => string)) => void;
  filterPills: ActiveFilterPill[];
  hasActiveFilters: boolean;
  onClearFilters: () => void;
};

export function ResultsView({
  results,
  visibleResults,
  groups,
  mode,
  setMode,
  availability,
  important,
  excluded,
  shortName,
  customNames,
  quiPresence,
  quiState,
  quiOnly,
  onToggleQui,
  allowedResults,
  matching,
  trashRanks,
  tiersEnabled,
  lastSearch,
  accounts,
  grabModeEnabled,
  grabStates,
  grabTargetLabel,
  grabTargetKind,
  onGrab,
  textFilter,
  onTextFilterChange,
  filterPills,
  hasActiveFilters,
  onClearFilters,
}: ResultsViewProps) {
  const storedSort = useResultSort();
  // Without quality tiers there is no score to sort by.
  const sort = storedSort === 'score' && !tiersEnabled ? 'best' : storedSort;
  const coverage = useMemo(() => trackerCoverage(groups), [groups]);
  const displayGroups = useMemo(() => {
    const cards: DisplayGroup[] =
      mode === 'groups'
        ? groups
        : visibleResults.map((row) => ({
            representative: null,
            rows: [row],
            evidence: 'single' as const,
          }));
    return sortCards(cards, sort, coverage, (row) => trashRanks?.get(row)?.score ?? 0);
  }, [mode, groups, visibleResults, sort, coverage, trashRanks]);

  if (results === null) return null;

  const showFilterBar =
    allowedResults.length > 0 || filterPills.length > 0 || textFilter.trim().length > 0;

  return (
    <section className="match-results results-arrive" aria-live="polite">
      <div className="results-heading">
        <div>
          <div className="match-eyebrow">
            {lastSearch?.mode === 'deep' ? 'DEEPER SEARCH RESULTS' : 'SEARCH RESULTS'}
          </div>
          <h2>
            {visibleResults.length} results. <span>{groups.length} release groups.</span>
          </h2>
        </div>
        <div className="results-actions">
          {showFilterBar && (
            <QuickFilterInput textFilter={textFilter} onTextFilterChange={onTextFilterChange} />
          )}
          <QuiSearchStatus
            state={quiState}
            trackerOnly={mode === 'all'}
            only={quiOnly}
            onToggle={onToggleQui}
          />
          {allowedResults.length > 0 && <ResultSortSelect sort={sort} hasScores={tiersEnabled} />}
          <div className="view-switch">
            <button aria-pressed={mode === 'groups'} onClick={() => setMode('groups')}>
              Grouped
            </button>
            <button aria-pressed={mode === 'all'} onClick={() => setMode('all')}>
              All results
            </button>
          </div>
        </div>
      </div>

      {showFilterBar && <ActiveFilterPills pills={filterPills} onClearAll={onClearFilters} />}

      {visibleResults.length === 0 && (
        <div className="match-empty">
          {allowedResults.length ? (
            <>
              <span>No results match these filters.</span>
              {hasActiveFilters && (
                <Button variant="outline" size="sm" onClick={onClearFilters}>
                  Clear filters
                </Button>
              )}
            </>
          ) : (
            'No results returned. Try another title or season spelling.'
          )}
        </div>
      )}

      <div key={mode} className="results-mode-transition">
        {displayGroups.map((group) => {
          const primaryRow = group.rows[0]!;
          return (
            <ReleaseGroupCard
              key={`${primaryRow.indexerId}:${primaryRow.guid}`}
              group={group}
              flat={mode !== 'groups'}
              trackers={availability.trackers}
              important={important}
              excluded={excluded}
              shortName={shortName}
              customNames={customNames}
              quiPresence={quiPresence}
              matching={matching}
              accounts={accounts}
              grabModeEnabled={grabModeEnabled}
              grabStates={grabStates}
              grabTargetLabel={grabTargetLabel}
              grabTargetKind={grabTargetKind}
              onGrab={onGrab}
              trashRank={trashRanks?.get(primaryRow)}
            />
          );
        })}
      </div>
    </section>
  );
}
