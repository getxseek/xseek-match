import { Award, ChevronDown } from 'lucide-react';
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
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
  GIB,
  goalNote,
  grabImpact,
  grabNote,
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

function formatDays(days: number): string {
  if (days < 1) return 'Under a day';
  if (days > 365) return 'Over a year';
  const whole = Math.round(days);
  return `About ${whole} day${whole === 1 ? '' : 's'}`;
}

type Detail = {
  label: string;
  value: string;
  tone?: GrabNoteType['tone'] | 'goal';
  /** Shares of a goal, as percentages: what's there now and what the grab adds. */
  progress?: { now: number; added: number };
};

/** "920.0 → 861.9 GiB", or an empty string when the rounded value stays the same. */
function formatChange(before: string | undefined, after: string): string {
  if (before === undefined) return after;
  if (before === after) return '';
  const [amount, unit] = before.split(' ');
  return unit && after.endsWith(` ${unit}`) ? `${amount} → ${after}` : `${before} → ${after}`;
}

/** What the grab would change on the tracker, and anything there that needs attention. */
function grabDetails(
  row: Result,
  account: TrackerAccount | undefined,
  rules?: TrackerRules,
): Detail[] {
  const impact = account && grabImpact(account, row.size, isFreeleech(row), rules);
  const goal = goalNote(account, row.size) ? account?.goal : undefined;
  const seedHours = minSeedHours(rules, row.title, row.size);
  const exempt = rules?.seedExemptRatio;
  const goalShare = goal ? (account!.seedSizeGib! / goal.seedSizeGib) * 100 : 0;
  return [
    {
      label: 'Freeleech',
      value: account && isFreeleech(row) ? 'No ratio cost' : '',
      tone: 'free' as const,
    },
    {
      label: 'Ratio',
      value:
        impact?.ratioAfter === undefined
          ? ''
          : formatChange(impact.ratioBefore?.toFixed(2), impact.ratioAfter.toFixed(2)),
      tone:
        impact?.belowMinimum !== undefined
          ? ('danger' as const)
          : impact?.belowRank
            ? ('warning' as const)
            : undefined,
    },
    {
      label: 'Minimum ratio',
      value: impact?.belowMinimum === undefined ? '' : String(impact.belowMinimum),
    },
    ...[impact?.belowRank, impact?.belowNextRank].map((rank) => ({
      label: rank ? `${rank.name} needs` : '',
      value: rank ? `${rank.minRatio} ratio` : '',
      tone: 'warning' as const,
    })),
    {
      label: 'Buffer',
      value:
        impact?.bufferAfterGib === undefined
          ? ''
          : formatChange(formatGib(account!.bufferGib!), formatGib(impact.bufferAfterGib)),
      tone: impact?.overBuffer ? ('danger' as const) : undefined,
    },
    {
      label: 'Earned back in',
      value:
        impact?.overBuffer && impact.recoveryDays !== undefined
          ? formatDays(impact.recoveryDays)
          : '',
    },
    {
      label: 'Seed size',
      value: goal
        ? formatChange(
            formatGib(account!.seedSizeGib!),
            formatGib(account!.seedSizeGib! + row.size / GIB),
          )
        : '',
      tone: 'free' as const,
    },
    {
      label: goal ? `${goal.rank} needs` : '',
      value: goal ? formatGib(goal.seedSizeGib) : '',
      tone: 'goal' as const,
      progress: goal && {
        now: goalShare,
        added: Math.min(100 - goalShare, (row.size / GIB / goal.seedSizeGib) * 100),
      },
    },
    {
      label: 'Seed time',
      value: seedHours
        ? `${formatSeedTime(seedHours)}${exempt ? ` or ${exempt.toFixed(1)} ratio` : ''}`
        : '',
    },
    {
      label: 'Warnings',
      value: account?.warnings ? String(account.warnings) : '',
      tone: 'warning' as const,
    },
  ].filter((detail) => detail.value);
}

/** The rest of the account and the tracker's rules, for the part of the card that starts folded. */
function moreDetails(
  row: Result,
  account: TrackerAccount | undefined,
  rules: TrackerRules | undefined,
  shown: Detail[],
): Detail[] {
  const impact = account && grabImpact(account, row.size, isFreeleech(row), rules);
  const gib = (value: number | undefined) => (value === undefined ? '' : formatGib(value));
  return [
    { label: 'Ratio', value: account?.ratio?.toFixed(2) ?? '' },
    { label: 'Buffer', value: gib(account?.bufferGib) },
    {
      label: 'Earned back in',
      value: impact?.recoveryDays === undefined ? '' : formatDays(impact.recoveryDays),
    },
    { label: 'Seed size', value: gib(account?.seedSizeGib) },
    {
      label: account?.goal ? `${account.goal.rank} needs` : '',
      value: gib(account?.goal?.seedSizeGib),
    },
    { label: 'Seeding', value: account?.seeding?.toLocaleString() ?? '' },
    {
      label: 'Promotion',
      value: account?.target ? `${account.target.met} of ${account.target.total} met` : '',
    },
    { label: 'Minimum ratio', value: rules?.minRatio ? String(rules.minRatio) : '' },
  ].filter(({ label, value }) => value && !shown.some((detail) => detail.label === label));
}

function DetailList({ details }: { details: Detail[] }) {
  return details.map(({ label, value, tone, progress }) => {
    const arrow = value.indexOf('→') + 1;
    return (
      <Fragment key={label}>
        <span className="account-card-row">
          <span>{label}</span>
          <span className={tone ? `is-${tone}` : undefined}>
            {arrow > 0 && <span className="account-card-before">{value.slice(0, arrow)}</span>}
            {value.slice(arrow)}
          </span>
        </span>
        {progress && (
          <span className="account-card-progress" aria-hidden="true">
            <span style={{ width: `${progress.now}%` }} />
            <span style={{ width: `${progress.added}%` }} />
          </span>
        )}
      </Fragment>
    );
  });
}

type AccountCardProps = {
  row: Result;
  name: string;
  account?: TrackerAccount;
  rules?: TrackerRules;
  className: string;
  /** Names the button when it only has an icon. Such a button repeats the tracker name's card. */
  iconLabel?: string;
  children: ReactNode;
};

/** Long enough to move the mouse from the name to the card. */
const CLOSE_DELAY = 200;

/** A button that opens a card with what the grab would change on the tracker. */
function AccountCard({
  row,
  name,
  account,
  rules,
  className,
  iconLabel,
  children,
}: AccountCardProps) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const button = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const above = useRef<boolean | null>(null);
  const closing = useRef<number | undefined>(undefined);
  const id = useId();

  function show(): void {
    window.clearTimeout(closing.current);
    setOpen(true);
  }

  function close(): void {
    window.clearTimeout(closing.current);
    above.current = null;
    setOpen(false);
    setExpanded(false);
  }

  function closeSoon(): void {
    window.clearTimeout(closing.current);
    closing.current = window.setTimeout(close, CLOSE_DELAY);
  }

  useEffect(() => () => window.clearTimeout(closing.current), []);

  useLayoutEffect(() => {
    if (!open || !button.current || !card.current) return;
    const anchor = button.current.getBoundingClientRect();
    const box = card.current.getBoundingClientRect();
    const below = anchor.bottom + 8;
    // Unfolding keeps the side it opened on, so the card stays under the mouse.
    above.current ??= below + box.height >= window.innerHeight;
    const top = above.current ? anchor.top - box.height - 8 : below;
    setPosition({
      left: Math.max(12, Math.min(anchor.left, window.innerWidth - box.width - 12)),
      top: Math.max(12, Math.min(top, window.innerHeight - box.height - 12)),
    });
  }, [open, expanded]);

  useEffect(() => {
    if (!open) return;
    const inside = (event: Event) =>
      button.current?.contains(event.target as Node) ||
      card.current?.contains(event.target as Node);
    const outside = (event: Event) => {
      if (!inside(event)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (card.current?.contains(document.activeElement)) button.current?.focus();
      close();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', outside, true);
    };
  }, [open]);

  const grab = grabDetails(row, account, rules);
  const rest = moreDetails(row, account, rules, grab);
  // Without an account there are only a few rules, so nothing is folded.
  const main = account ? grab : [...grab, ...rest];
  const more = account ? rest : [];
  const problem = account && accountProblem(account);

  if (!account && !main.length) return children;
  return (
    <>
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={iconLabel}
        // The tracker name already gives the keyboard this card.
        tabIndex={iconLabel ? -1 : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onPointerEnter={(event) => event.pointerType === 'mouse' && show()}
        onPointerLeave={(event) => event.pointerType === 'mouse' && closeSoon()}
        onFocus={(event) => event.currentTarget.matches(':focus-visible') && show()}
        onBlur={(event) => !card.current?.contains(event.relatedTarget) && close()}
        onKeyDown={(event) => {
          // The card sits at the end of the page, so Tab has to be led into it.
          if (event.key !== 'Tab' || event.shiftKey || !toggle.current) return;
          event.preventDefault();
          toggle.current.focus();
        }}
        onClick={show}
      >
        {children}
      </button>
      {open &&
        createPortal(
          <div
            ref={card}
            id={id}
            role="dialog"
            aria-label={`Your account on ${name}`}
            className="account-card"
            style={position}
            onPointerEnter={show}
            onPointerLeave={(event) => event.pointerType === 'mouse' && closeSoon()}
            // Keeps focus on the name, whose blur closes the card.
            onMouseDown={(event) => event.preventDefault()}
          >
            <span className="account-card-title">
              <strong>{name}</strong>
              {account?.group && <span>{account.group}</span>}
            </span>
            <DetailList details={main} />
            {expanded && (
              <div id={`${id}-more`} className="account-card-more">
                <DetailList details={more} />
              </div>
            )}
            {account && (
              <span className="account-card-note">
                {problem && <span className="is-warning">{problem}</span>}
                <span className="account-card-row">
                  <span>{refreshedAgo(account.updatedAt)}</span>
                  {more.length > 0 && (
                    <button
                      ref={toggle}
                      type="button"
                      aria-label={expanded ? 'Less' : 'More'}
                      aria-expanded={expanded}
                      aria-controls={expanded ? `${id}-more` : undefined}
                      onClick={() => setExpanded(!expanded)}
                      onBlur={(event) => event.relatedTarget !== button.current && close()}
                      onKeyDown={(event) => {
                        if (event.key !== 'Tab') return;
                        // Back to the name: Shift+Tab stops there, Tab carries on from it.
                        if (event.shiftKey) event.preventDefault();
                        button.current?.focus();
                        if (!event.shiftKey) close();
                      }}
                    >
                      <ChevronDown size={16} aria-hidden="true" />
                    </button>
                  )}
                </span>
              </span>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

type TrackerNameProps = {
  row: Result;
  name: string;
  icon?: string;
  account?: TrackerAccount;
  rules?: TrackerRules;
};

export function TrackerName({ row, name, icon, account, rules }: TrackerNameProps) {
  return (
    <span className="result-indexer">
      <AccountCard
        row={row}
        name={name}
        account={account}
        rules={rules}
        className="result-indexer-button"
      >
        <span className="result-indexer-name">
          <IndexerIcon src={icon} />
          <span>{name}</span>
        </span>
      </AccountCard>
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

/** Marks a release that moves the account towards its seed size goal, and opens the card. */
/** One chevron when a grab adds to the goal, two when it reaches it. */
function GoalChevrons({ double }: { double: boolean }) {
  const height = double ? 11 : 7;
  return (
    <svg
      className="goal-chevrons"
      width={10}
      height={height}
      viewBox={`0 0 10 ${height}`}
      aria-hidden="true"
    >
      <path d="M1.5 5.5 5 2l3.5 3.5" />
      {double && <path d="M1.5 9.5 5 6l3.5 3.5" />}
    </svg>
  );
}

export function GoalBadge({ row, name, account, rules }: Omit<TrackerNameProps, 'icon'>) {
  const note = goalNote(account, row.size);
  return (
    note && (
      <AccountCard
        row={row}
        name={name}
        account={account}
        rules={rules}
        className="goal-badge"
        iconLabel={note.text}
      >
        <span className={note.reached ? 'yata-mark goal-reached' : 'yata-mark'} />
        <GoalChevrons double={note.reached} />
      </AccountCard>
    )
  );
}

export function BestPick({ reason }: { reason: string }) {
  return (
    <span className="best-pick" role="img" aria-label="Best pick" title={`Best pick: ${reason}`}>
      <Award size={15} aria-hidden="true" />
    </span>
  );
}
