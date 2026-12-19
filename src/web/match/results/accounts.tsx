import { Award } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isFreeleech, type Result } from '../../../domain/matching/group';
import {
  formatSeedTime,
  minSeedHours,
  type TrackerRules,
} from '../../../domain/tracker-rules/tracker-rules';
import {
  accountProblem,
  formatGib,
  goalProgress,
  grabImpact,
  grabNote,
  hitAndRunNote,
  refreshedAgo,
  type GrabNote as GrabNoteType,
  type TrackerAccount,
} from '../../../tracker-accounts';
import { authFetch } from '../auth/auth-client';
import { IndexerIcon } from './result-presenters';

export type TrackerAccounts = Record<number, TrackerAccount>;

/** Account standing per indexer id. Empty when no Yata connection is enabled. */
export function useTrackerAccounts(refreshKey: number): TrackerAccounts {
  const [accounts, setAccounts] = useState<TrackerAccounts>({});
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const update = () => setRevision((value) => value + 1);
    window.addEventListener('integrations-changed', update);
    return () => window.removeEventListener('integrations-changed', update);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const listed = await authFetch('/api/match/integrations', { signal: controller.signal });
        if (!listed.ok) throw Error();
        if (!(await listed.json()).capabilities?.includes('tracker-accounts')) {
          setAccounts({});
          return;
        }
        const response = await authFetch('/api/match/integrations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'accounts' }),
          signal: controller.signal,
        });
        if (!response.ok) throw Error();
        const data = (await response.json()) as { accounts: TrackerAccount[] };
        setAccounts(Object.fromEntries(data.accounts.map((row) => [row.indexerId, row])));
      } catch {
        if (!controller.signal.aborted) setAccounts({});
      }
    })();
    return () => controller.abort();
  }, [refreshKey, revision]);

  return accounts;
}

function formatRatio(value: number | undefined): string {
  return value === undefined ? '?' : value.toFixed(2);
}

function formatDays(days: number): string {
  if (days < 1) return 'Under a day';
  if (days > 365) return 'Over a year';
  const whole = Math.round(days);
  return `About ${whole} day${whole === 1 ? '' : 's'}`;
}

type Detail = { label: string; value: string; tone?: GrabNoteType['tone'] };

function accountDetails(account: TrackerAccount, rules?: TrackerRules): Detail[] {
  const attention = hitAndRunNote(account, rules);
  return [
    { label: 'Ratio', value: account.ratio === undefined ? '' : formatRatio(account.ratio) },
    {
      label: 'Buffer',
      value: account.bufferGib === undefined ? '' : formatGib(account.bufferGib),
    },
    {
      label: 'Seed size',
      value: account.seedSizeGib === undefined ? '' : formatGib(account.seedSizeGib),
    },
    {
      label: account.goal ? `${account.goal.rank} needs` : '',
      value: account.goal ? formatGib(account.goal.seedSizeGib) : '',
    },
    { label: 'Seeding', value: account.seeding?.toLocaleString() ?? '' },
    {
      label: 'Hit and runs',
      value:
        account.hitAndRuns === undefined
          ? ''
          : `${account.hitAndRuns}${account.newHitAndRuns && !rules?.hitAndRunsAreCurrent ? ` (${account.newHitAndRuns} new)` : ''}`,
      tone: attention ? ('warning' as const) : undefined,
    },
    {
      label: 'Warnings',
      value: account.warnings ? String(account.warnings) : '',
      tone: 'warning' as const,
    },
    {
      label: 'Promotion',
      value: account.target ? `${account.target.met} of ${account.target.total} met` : '',
    },
  ].filter((detail) => detail.value);
}

function grabDetails(
  row: Result,
  account: TrackerAccount | undefined,
  rules?: TrackerRules,
): Detail[] {
  const impact = account && grabImpact(account, row.size, isFreeleech(row), rules);
  const seedHours = minSeedHours(rules, row.title, row.size);
  const exempt = rules?.seedExemptRatio;
  return [
    {
      label: 'Ratio after',
      value: impact?.ratioAfter === undefined ? '' : formatRatio(impact.ratioAfter),
      tone: impact?.belowMinimum === undefined ? undefined : ('danger' as const),
    },
    {
      label: 'Buffer after',
      value: impact?.bufferAfterGib === undefined ? '' : formatGib(impact.bufferAfterGib),
      tone: impact?.overBuffer ? ('danger' as const) : undefined,
    },
    ...[impact?.belowRank, impact?.belowNextRank].map((rank) => ({
      label: rank ? `${rank.name} needs` : '',
      value: rank ? `${rank.minRatio} ratio` : '',
      tone: 'warning' as const,
    })),
    {
      label: 'Earned back in',
      value: impact?.recoveryDays === undefined ? '' : formatDays(impact.recoveryDays),
    },
    {
      label: 'Seed time',
      value: seedHours
        ? `${formatSeedTime(seedHours)}${exempt ? ` or ${exempt.toFixed(1)} ratio` : ''}`
        : '',
    },
    { label: 'Minimum ratio', value: rules?.minRatio ? String(rules.minRatio) : '' },
  ].filter((detail) => detail.value);
}

function DetailList({ details }: { details: Detail[] }) {
  return details.map(({ label, value, tone }) => (
    <span className="account-card-row" key={label}>
      <span>{label}</span>
      <span className={tone ? `is-${tone}` : undefined}>{value}</span>
    </span>
  ));
}

type TrackerNameProps = {
  row: Result;
  name: string;
  icon?: string;
  account?: TrackerAccount;
  rules?: TrackerRules;
};

/** Tracker name, its seeding time, and a card with the account's standing and the grab's effect. */
export function TrackerName({ row, name, icon, account, rules }: TrackerNameProps) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const button = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLSpanElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    if (!open || !button.current || !card.current) return;
    const anchor = button.current.getBoundingClientRect();
    const box = card.current.getBoundingClientRect();
    const below = anchor.bottom + 8;
    setPosition({
      left: Math.max(12, Math.min(anchor.left, window.innerWidth - box.width - 12)),
      top:
        below + box.height < window.innerHeight ? below : Math.max(12, anchor.top - box.height - 8),
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const outside = (event: PointerEvent) => {
      if (!button.current?.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  const label = (
    <span className="result-indexer-name">
      <IndexerIcon src={icon} />
      <span>{name}</span>
    </span>
  );
  const standing = account ? accountDetails(account, rules) : [];
  const grab = grabDetails(row, account, rules);
  const problem = account && accountProblem(account);
  const seedHours = minSeedHours(rules, row.title, row.size);

  return (
    <span className="result-indexer">
      {account || grab.length ? (
        <button
          ref={button}
          type="button"
          className="result-indexer-button"
          aria-describedby={open ? id : undefined}
          onPointerEnter={(event) => event.pointerType === 'mouse' && setOpen(true)}
          onPointerLeave={(event) => event.pointerType === 'mouse' && setOpen(false)}
          onFocus={(event) => event.currentTarget.matches(':focus-visible') && setOpen(true)}
          onBlur={() => setOpen(false)}
          onClick={() => setOpen(true)}
        >
          {label}
        </button>
      ) : (
        label
      )}
      {seedHours && <span className="seed-time">Seed {formatSeedTime(seedHours)}</span>}
      {open &&
        createPortal(
          <span ref={card} id={id} role="tooltip" className="account-card" style={position}>
            <span className="account-card-title">
              <strong>{name}</strong>
              {account?.group && <span>{account.group}</span>}
            </span>
            <DetailList details={standing} />
            {standing.length > 0 && grab.length > 0 && <span className="account-card-divider" />}
            <DetailList details={grab} />
            {account && (
              <span className="account-card-note">
                {problem && <span className="is-warning">{problem}</span>}
                {refreshedAgo(account.updatedAt)}
              </span>
            )}
          </span>,
          document.body,
        )}
    </span>
  );
}

/** What the grab costs, under the release size. */
export function GrabNote({
  row,
  account,
  rules,
}: {
  row: Result;
  account?: TrackerAccount;
  rules?: TrackerRules;
}) {
  const note = grabNote(account, row.size, isFreeleech(row), rules);
  return note && <small className={`grab-note is-${note.tone}`}>{note.text}</small>;
}

/** Marks a release that moves the account towards its seed size goal. */
export function GoalBadge({ row, account }: { row: Result; account?: TrackerAccount }) {
  const progress = goalProgress(account, row.size);
  return (
    progress && (
      <span className="goal-badge" title={progress.detail}>
        <img src="/icons/yata.svg" width={14} height={14} alt="" />
        {progress.text}
      </span>
    )
  );
}

export function BestPick({ reason }: { reason: string }) {
  return (
    <span className="best-pick" title={reason}>
      <Award size={13} aria-hidden="true" />
      Best pick
    </span>
  );
}
