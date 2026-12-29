import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Database,
  Download,
  Fingerprint,
  Layers,
  LoaderCircle,
  Sprout,
  ShieldCheck,
  Triangle,
  X,
} from 'lucide-react';
import { isFreeleech, sizeConsistency, type Result } from '../../../domain/matching/group';
import { preferredQuiMatches } from '../../../qui-result';
import type { TrackerRules } from '../../../domain/tracker-rules/tracker-rules';
import { grabImpact, grabRisks, type TrackerAccount } from '../../../tracker-accounts';
import type { Presence } from './qui';
export function LazyReleaseDetails({
  children,
  flat = false,
  ...props
}: {
  children: React.ReactNode[];
  className: string;
  flat?: boolean;
}) {
  const [opened, setOpened] = useState(false);
  if (flat) return <div className="flat-result">{children[1]}</div>;
  return (
    <details {...props} onToggle={(event) => setOpened(event.currentTarget.open)}>
      {children[0]}
      {opened && children[1]}
    </details>
  );
}

export function ReleaseGroupWatermark({ name }: { name: string }) {
  const text = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = text.current;
    if (!element) return;
    const container = element.parentElement;
    if (!container) return;
    const fit = () => {
      element.style.fontSize = '';
      const natural = element.scrollWidth;
      const available = container.clientWidth;
      if (natural > available) {
        const size = parseFloat(getComputedStyle(element).fontSize);
        element.style.fontSize = `${(size * available) / natural}px`;
      }
    };
    const observer = new ResizeObserver(fit);
    observer.observe(container);
    fit();
    return () => observer.disconnect();
  }, [name]);
  return (
    <span className="release-group-watermark" aria-hidden="true">
      <span ref={text}>{name}</span>
    </span>
  );
}
export function SizeConsistency({ rows, allowed }: { rows: Result[]; allowed: number }) {
  const stats = sizeConsistency(rows, allowed / 100);
  if (stats.known < 2 || stats.agree === stats.known) return null;
  const label =
    stats.known < 2
      ? 'Not enough reported sizes'
      : `${stats.agree}/${stats.known} sizes within ${allowed}%${!stats.majority ? ' · no majority' : ''}${stats.outliers.length ? ` · ${stats.outliers.length} outlier${stats.outliers.length === 1 ? '' : 's'}` : ''}`;
  return (
    <span
      className={`size-consistency ${stats.outliers.length ? 'has-outliers' : ''}`}
      title={`${label}${stats.missing ? ` · ${stats.missing} missing size` : ''}. Counts are listings.`}
      aria-label={`${label}${stats.missing ? ` · ${stats.missing} missing size` : ''}`}
    >
      <Layers size={12} />
      <span>
        {stats.agree}/{stats.known}
      </span>
      {stats.outliers.length > 0 && <Triangle size={10} />}
    </span>
  );
}
export function MatchEvidence({ evidence, rows }: { evidence: string; rows: Result[] }) {
  if (evidence === 'single') return null;
  const known = rows.map((r) => r.size).filter((size) => size > 0);
  const complete = known.length === rows.length;
  const delta =
    known.length > 1 ? ((Math.max(...known) - Math.min(...known)) / Math.max(...known)) * 100 : 0;
  const label =
    evidence === 'hash'
      ? 'Same infohash'
      : evidence === 'release'
        ? 'High confidence · release metadata and size agree'
        : complete
          ? `Release match · size spread ${delta.toFixed(1)}%`
          : 'Release match · size missing';
  return (
    <span
      className={`match-evidence evidence-${evidence}`}
      role="img"
      aria-label={label}
      title={label}
    >
      {evidence === 'hash' ? (
        <Fingerprint size={14} />
      ) : evidence === 'release' ? (
        <ShieldCheck size={15} />
      ) : (
        <>
          <Triangle size={12} />
          <span>{complete ? `${delta.toFixed(1)}%` : '?'}</span>
        </>
      )}
    </span>
  );
}
export function IndexerIcon({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false);
  const [tint, setTint] = useState<string>();
  const imageRef = useRef<HTMLImageElement>(null);
  useEffect(() => {
    setFailed(false);
    setTint(undefined);
    const image = imageRef.current;
    if (image?.complete && image.naturalWidth) inspect(image);
  }, [src]);
  function inspect(image: HTMLImageElement) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 32;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return;
      context.drawImage(image, 0, 0, 32, 32);
      const { data } = context.getImageData(0, 0, 32, 32);
      let weight = 0,
        brightness = 0,
        chroma = 0,
        transparent = 0,
        brightWeight = 0;
      for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i + 3]! / 255;
        if (alpha < 0.1) transparent++;
        if (alpha < 0.2) continue;
        const r = data[i]!,
          g = data[i + 1]!,
          b = data[i + 2]!;
        if (Math.max(r, g, b) > 140) brightWeight += alpha;
        weight += alpha;
        brightness += (0.2126 * r + 0.7152 * g + 0.0722 * b) * alpha;
        chroma += (Math.max(r, g, b) - Math.min(r, g, b)) * alpha;
      }
      const neutral = weight > 0 && transparent > (data.length / 4) * 0.05 && chroma / weight < 18;
      // Limit tinting to neutral artwork with transparent surroundings: dark marks vanish on dark
      // themes, bright ones on light themes.
      if (neutral && brightness / weight < 90 && brightWeight / weight < 0.02)
        setTint('icon-neutral-tint');
      else if (neutral && brightness / weight > 200) setTint('icon-bright-tint');
      else setTint(undefined);
    } catch {
      setTint(undefined);
    }
  }
  return (
    <span className="result-indexer-icon" aria-hidden="true">
      {src && !failed ? (
        <img
          ref={imageRef}
          className={tint}
          src={src}
          alt=""
          loading="lazy"
          onLoad={(e) => inspect(e.currentTarget)}
          onError={() => setFailed(true)}
        />
      ) : (
        <Database size={12} />
      )}
    </span>
  );
}

type GrabTargetLabel = { kind: 'prowlarr' | 'qui'; label: string; crossSeed?: boolean };
/** `unknown`: no usable reply, so the release may or may not have been sent. */
export type GrabRowState =
  | { status: 'grabbing' | 'grabbed'; target: GrabTargetLabel }
  | { status: 'error' | 'unknown'; target: GrabTargetLabel; error: string };

export function grabRowKey(row: Pick<Result, 'indexerId' | 'guid'>): string {
  return `${row.indexerId}:${row.guid}`;
}

/** A client that holds this release from another tracker, so it can be cross-seeded there. */
function crossSeedMatch(matches: Presence[]): Presence | undefined {
  const usable = matches.filter(
    (match) =>
      match.evidence === 'release' &&
      match.connectionId &&
      match.instanceId &&
      match.state !== 'downloading' &&
      match.state !== 'checking',
  );
  return usable.find((match) => match.state === 'seeding') ?? usable[0];
}

export function GrabButton({
  row,
  displayName,
  quiMatches,
  account,
  rules,
  state,
  targetLabel = 'Prowlarr',
  targetKind = 'prowlarr',
  onGrab,
}: {
  row: Result;
  displayName: string;
  quiMatches: Presence[];
  account?: TrackerAccount;
  rules?: TrackerRules;
  state?: GrabRowState;
  targetLabel?: string;
  targetKind?: 'prowlarr' | 'qui';
  /** With a client that already has the release, cross-seeds it there instead of grabbing. */
  onGrab: (row: Result, crossSeed?: Presence) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [errorDismissed, setErrorDismissed] = useState(false);
  const slotRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setConfirming(false);
    setErrorDismissed(false);
  }, [row.guid, row.indexerId, state?.status]);

  useEffect(() => {
    if (!confirming) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!slotRef.current?.contains(event.target as Node)) {
        setConfirming(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setConfirming(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [confirming]);

  const actionVerb = targetKind === 'qui' ? `Grab to ${targetLabel}` : `Grab via ${targetLabel}`;

  if (state?.status === 'grabbed') {
    const sentLabel = `${state.target.crossSeed ? 'Cross-seeded in' : 'Sent to'} ${state.target.label}`;
    return (
      <span className="grab-slot">
        <span
          className="grab-icon-status is-grabbed"
          role="status"
          title={sentLabel}
          aria-label={`${sentLabel}: ${row.title} from ${displayName}`}
        >
          <Check size={15} />
        </span>
      </span>
    );
  }

  if (state?.status === 'grabbing') {
    return (
      <span className="grab-slot">
        <button
          type="button"
          className="grab-icon-button is-busy"
          disabled
          aria-busy="true"
          title={
            state.target.crossSeed
              ? `Cross-seeding in ${state.target.label}…`
              : `Grabbing via ${state.target.label}…`
          }
          aria-label={`${state.target.crossSeed ? 'Cross-seeding' : 'Grabbing'} ${row.title} from ${displayName}`}
        >
          <LoaderCircle size={15} className="search-spinner" />
        </button>
      </span>
    );
  }

  const preferredMatches = preferredQuiMatches(quiMatches);
  const entryMatches = preferredMatches.filter((match) => match.evidence === 'entry');
  if (entryMatches.length > 0) {
    const summary = entryMatches.map((match) => `${match.state} in ${match.client}`).join(', ');
    return (
      <span className="grab-slot">
        <button
          type="button"
          className="grab-icon-button is-present"
          disabled
          title={`Already in qui (${summary})`}
          aria-label={`Already in qui: ${summary}`}
        >
          <Check size={15} />
        </button>
      </span>
    );
  }

  const releaseInQui = preferredMatches.length > 0;
  const impact = account && grabImpact(account, row.size, isFreeleech(row), rules);
  const risks = grabRisks(impact);
  const maybeSent = state?.status === 'unknown';
  const needsConfirm = risks.length > 0 || releaseInQui || maybeSent;

  const warningReasons: string[] = [];
  const warningDetails = [...risks];
  if (impact?.belowMinimum !== undefined) warningReasons.push('Below minimum');
  if (impact?.overBuffer) warningReasons.push('Over buffer');
  if (releaseInQui) {
    const quiSummary = preferredMatches
      .map((match) => `${match.state} in ${match.client}`)
      .join(', ');
    warningReasons.push('In qui');
    warningDetails.push(`Same release in qui (${quiSummary})`);
  }

  if (maybeSent) {
    warningReasons.push('May already be sent');
    warningDetails.push(`May already be sent to ${state.target.label}`);
  }

  const confirmShortLabel = warningReasons.join(' · ');
  const confirmDetail = warningDetails.join(' · ');
  const failure = state?.status === 'error' || state?.status === 'unknown' ? state : undefined;
  const isError = failure?.status === 'error';
  const failureText = maybeSent ? 'May already be sent' : failure?.error;
  // After a failed ordinary grab the button stays a grab button.
  const crossSeed =
    failure && !failure.target.crossSeed ? undefined : crossSeedMatch(preferredMatches);
  const crossSeedLabel = crossSeed && `Cross-seed in ${crossSeed.client}`;

  return (
    <span className="grab-slot" ref={slotRef}>
      <button
        type="button"
        className={`grab-icon-button ${isError ? 'is-error' : crossSeed ? 'is-cross-seed' : needsConfirm ? 'is-warning' : ''}`}
        title={
          isError
            ? `${failure?.error} · Click to retry`
            : crossSeedLabel
              ? crossSeedLabel
              : confirmDetail
                ? `${actionVerb} · ${confirmDetail}`
                : actionVerb
        }
        aria-label={
          isError
            ? `Retry ${crossSeed ? 'cross-seed' : 'grab'} ${row.title} from ${displayName}`
            : crossSeedLabel
              ? `${crossSeedLabel}: ${row.title} from ${displayName}`
              : `${actionVerb}: ${row.title} from ${displayName}${needsConfirm ? ` (${confirmShortLabel})` : ''}`
        }
        aria-expanded={needsConfirm && !crossSeed ? confirming : undefined}
        onClick={() => {
          setErrorDismissed(false);
          if (crossSeed) {
            setConfirming(false);
            onGrab(row, crossSeed);
          } else if (needsConfirm) setConfirming((open) => !open);
          else onGrab(row);
        }}
      >
        {crossSeed ? <Sprout size={15} /> : <Download size={15} />}
      </button>

      {confirming && needsConfirm && (
        <div className="grab-popover" role="dialog" aria-label="Confirm grab">
          <span className="grab-popover-reason" title={confirmDetail}>
            {confirmShortLabel}
          </span>
          <button
            type="button"
            className="grab-popover-confirm"
            aria-label={`Confirm grab for ${row.title} from ${displayName}`}
            onClick={() => {
              setConfirming(false);
              onGrab(row);
            }}
          >
            Grab
          </button>
          <button
            type="button"
            className="grab-popover-cancel"
            aria-label="Cancel grab"
            onClick={() => setConfirming(false)}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {failure && !confirming && !errorDismissed && (
        <div className="grab-popover is-error" role="alert">
          <span className="grab-popover-error" title={failure.error}>
            {failureText}
          </span>
          <button
            type="button"
            className="grab-popover-confirm"
            aria-label={`${crossSeed ? 'Grab' : 'Retry grab for'} ${row.title} from ${displayName}${crossSeed ? ' instead' : ''}`}
            onClick={() => (needsConfirm ? setConfirming(true) : onGrab(row))}
          >
            {crossSeed ? 'Grab instead' : 'Retry'}
          </button>
          <button
            type="button"
            className="grab-popover-cancel"
            aria-label="Dismiss error"
            onClick={() => setErrorDismissed(true)}
          >
            <X size={13} />
          </button>
        </div>
      )}
    </span>
  );
}
