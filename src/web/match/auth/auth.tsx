import { ChevronRight, ArrowRight, Check, Copy, FlaskConical, Star } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { PasswordInput } from '../../components/ui/password-input';
import { SwitchButton } from '../../components/ui/switch-button';
import { ErrorBoundary } from '../error-boundary';
import App from '../main';
import { loadPreferences, preferences } from '../settings/common/preferences';
import { startTheme } from '../theme/bootstrap';
import { authFetch, responseJson, setCsrf } from './auth-client';
import '../../components/ui/controls.css';
import './auth.css';
import { warmIndexerIcons } from './warm-indexer-icons';
import { XmCollapseMark } from './xm-collapse-mark';
import { IndexerIcon } from '../results/result-presenters';

type AuthStatus = {
  setup: boolean;
  authenticated: boolean;
  username?: string;
  csrf?: string;
  onboarded: boolean;
  step?: string;
  oidc?: { enabled: boolean; linked: boolean; loginAvailable: boolean; displayName: string };
};

type ConnectionProbeResult = {
  ok: boolean;
  count?: number;
  error?: string;
  missing?: string[];
};

/** The step 2 handshake animation always gets at least this long. */
const MIN_CONNECTION_CHECK_MS = 3000;

const CONNECTION_FAILED = 'Connection check failed';

const MOCK_CONNECTION_FAILURE: ConnectionCheck = {
  state: 'failed',
  message:
    'Could not reach Prowlarr. Check PROWLARR_BASE_URL and container network access, then retry.',
};

async function authRequest(path: string, body?: unknown) {
  const response = await authFetch(
    `/api/auth/${path}`,
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
  const data = await responseJson(response);
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function ResetCommand({ label, command }: { label: string; command: string }) {
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(''), 2000);
    return () => clearTimeout(timer);
  }, [status]);

  return (
    <div className="reset-command">
      <span>{label}</span>
      <div>
        <code>{command}</code>
        <button
          type="button"
          aria-label={`Copy ${label} command`}
          title={status || 'Copy command'}
          onClick={() => {
            void navigator.clipboard
              .writeText(command)
              .then(() => setStatus('Copied'))
              .catch(() => setStatus('Copy failed'));
          }}
        >
          {status === 'Copied' ? <Check size={15} /> : <Copy size={15} />}
        </button>
      </div>
      <span className="sr-only" role="status">
        {status}
      </span>
    </div>
  );
}

function SetupSteps({ current }: { current: number }) {
  return (
    <ol className="setup-steps" aria-label={`Step ${current} of 3`}>
      {[1, 2, 3].map((step) => (
        <li
          key={step}
          aria-current={step === current ? 'step' : undefined}
          data-complete={step < current}
        >
          <span aria-hidden="true">
            <i />
          </span>
        </li>
      ))}
    </ol>
  );
}

function DebugCorner({
  authenticated,
  onPreview,
}: {
  authenticated: boolean;
  onPreview: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function restartOnboarding() {
    setBusy(true);
    setError('');
    try {
      await authRequest('debug/reset-onboarding', {});
      location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reset failed');
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-debug">
      <button
        className="debug-trigger"
        aria-label="Onboarding debug controls"
        title="Onboarding debug"
      >
        <FlaskConical size={16} />
      </button>
      <div className="debug-popover">
        <button disabled={!authenticated || busy} onClick={() => void restartOnboarding()}>
          {busy ? 'Restarting…' : 'Restart onboarding'}
        </button>
        <button disabled={!authenticated || busy} onClick={onPreview}>
          Preview connection failure
        </button>
        <small>
          {authenticated
            ? 'Deletes the test account and sessions. Keeps preferences.'
            : 'Sign in or create an account to replay setup.'}
        </small>
        {error && <small role="alert">{error}</small>}
      </div>
    </div>
  );
}

type AuthCredentialsStepProps = {
  setup?: boolean;
  username: string;
  setUsername: (value: string) => void;
  password: string;
  setPassword: (value: string) => void;
  remember: boolean;
  setRemember: (value: boolean) => void;
  busy: boolean;
  error: string;
  onSubmit: (event: FormEvent) => void;
};

function AuthCredentialsStep({
  setup,
  username,
  setUsername,
  password,
  setPassword,
  remember,
  setRemember,
  busy,
  error,
  onSubmit,
}: AuthCredentialsStepProps) {
  return (
    <>
      <form onSubmit={onSubmit}>
        <label>
          <span className="sr-only">Username</span>
          <input
            placeholder="Username"
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            required
            maxLength={64}
            autoFocus
          />
        </label>
        <label>
          <span className="sr-only">Password</span>
          <PasswordInput
            wrapperClassName="auth-password"
            placeholder="Password"
            autoComplete={setup ? 'new-password' : 'current-password'}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
            minLength={setup ? 8 : undefined}
          />
        </label>
        <div className="auth-check">
          <span>Remember me on this device</span>
          <SwitchButton
            label="Remember me on this device"
            checked={remember}
            onToggle={() => setRemember(!remember)}
          />
        </div>
        {error && (
          <p role="alert" className="auth-error">
            {error}
          </p>
        )}
        <button className="auth-primary" disabled={busy}>
          {busy ? 'Please wait…' : setup ? 'Create account' : 'Sign in'}
        </button>
      </form>

      {!setup && (
        <details className="disclosure">
          <summary>
            <ChevronRight size={13} aria-hidden="true" />
            Forgot your password?
          </summary>
          <div className="reset-commands">
            <ResetCommand
              label="Docker"
              command="docker compose exec xseek-match node build/server/reset-password.js"
            />
            <ResetCommand label="Native installation" command="npm run reset-password" />
            <p>Follow the password prompts.</p>
          </div>
        </details>
      )}
    </>
  );
}

type ConnectionCheck =
  | { state: 'checking' }
  /** Connected, and quietly syncing indexers (and their icons) before showing the result. */
  | { state: 'syncing' }
  | { state: 'connected'; count?: number }
  | { state: 'failed'; message: string; missing?: string[] };

type OnboardingConnectionStepProps = {
  check: ConnectionCheck;
  onReview: () => void;
  onRetry: () => void;
};

const CONNECTION_CLASS = {
  checking: 'checking',
  syncing: 'checking',
  connected: 'ready',
  failed: 'waiting',
} as const;

function OnboardingConnectionStep({ check, onReview, onRetry }: OnboardingConnectionStepProps) {
  return (
    <>
      <p>We’re connecting to your environment-defined Prowlarr.</p>
      <div
        className={`auth-connection connection-${CONNECTION_CLASS[check.state]}`}
        role="status"
        aria-live="polite"
      >
        {check.state === 'checking' || check.state === 'syncing' ? (
          <>
            <div className="connection-handshake" aria-hidden="true">
              <span className="handshake-xm">
                x<b>m</b>
              </span>
              <i />
              <i />
              <i />
              <span className="handshake-prowlarr">
                <img src="/icons/prowlarr.svg" alt="" />
              </span>
            </div>
            {check.state === 'syncing' ? (
              <>
                <strong>Connected to your Prowlarr</strong>
                <span className="connection-discovered">
                  Syncing your indexers<span className="connection-dots">…</span>
                </span>
              </>
            ) : (
              <strong>
                Connecting to Prowlarr<span className="connection-dots">…</span>
              </strong>
            )}
          </>
        ) : check.state === 'connected' ? (
          <>
            <div className="connection-success" aria-hidden="true">
              <Check size={34} strokeWidth={3.5} />
            </div>
            <strong>Connected</strong>
            <span className="connection-discovered">Discovered {check.count} indexers</span>
          </>
        ) : (
          <>
            <strong>{check.message}</strong>
            {check.missing && <p>Missing: {check.missing.join(', ')}</p>}
          </>
        )}
      </div>

      {check.state === 'connected' && (
        <button className="auth-primary" onClick={onReview}>
          Review trackers
        </button>
      )}
      {check.state === 'failed' && (
        <button className="auth-primary" onClick={onRetry}>
          Retry connection
        </button>
      )}
    </>
  );
}

type DiscoveredTracker = { id: number; name: string; icon?: string };

type TrackersActivity = 'idle' | 'discovering' | 'saving';

type OnboardingTrackersStepProps = {
  activity: TrackersActivity;
  error: string;
  trackers: DiscoveredTracker[];
  excluded: number[];
  setExcluded: (updater: (prev: number[]) => number[]) => void;
  important: number[];
  setImportant: (updater: (prev: number[]) => number[]) => void;
  onFinish: () => void;
};

function OnboardingTrackersStep({
  activity,
  error,
  trackers,
  excluded,
  setExcluded,
  important,
  setImportant,
  onFinish,
}: OnboardingTrackersStepProps) {
  const enabledCount = trackers.filter((tracker) => !excluded.includes(tracker.id)).length;

  return (
    <>
      <div className="onboarding-tracker-count">
        {activity === 'discovering' ? 'Discovering indexers…' : `${trackers.length} discovered`}{' '}
        <span>·</span> {enabledCount} enabled
      </div>

      <div className="onboarding-trackers">
        {activity === 'discovering' && trackers.length === 0
          ? Array.from({ length: 8 }, (_, index) => (
              <div className="onboarding-tracker-skeleton" key={index} aria-hidden="true">
                <span />
              </div>
            ))
          : trackers.map((tracker) => {
              const isDisabled = excluded.includes(tracker.id);
              const isImportant = important.includes(tracker.id);

              return (
                <div key={tracker.id} className={isDisabled ? 'onboarding-tracker-disabled' : ''}>
                  <IndexerIcon src={tracker.icon} />
                  <span>{tracker.name}</span>
                  <button
                    type="button"
                    aria-label={`Favorite ${tracker.name}`}
                    aria-pressed={isImportant}
                    onClick={() =>
                      setImportant((prev) => {
                        const next = prev.includes(tracker.id)
                          ? prev.filter((id) => id !== tracker.id)
                          : [...prev, tracker.id];
                        preferences.setItem('xseek-match-important', JSON.stringify(next));
                        return next;
                      })
                    }
                  >
                    <Star size={16} fill={isImportant ? 'currentColor' : 'none'} />
                  </button>
                  <SwitchButton
                    label={`Enable ${tracker.name}`}
                    checked={!isDisabled}
                    onToggle={() =>
                      setExcluded((prev) => {
                        const next = prev.includes(tracker.id)
                          ? prev.filter((id) => id !== tracker.id)
                          : [...prev, tracker.id];
                        preferences.setItem('xseek-match-excluded-trackers', JSON.stringify(next));
                        return next;
                      })
                    }
                  />
                </div>
              );
            })}
      </div>

      {activity === 'idle' && trackers.length === 0 && !error && (
        <p>
          No searchable torrent indexers yet. Add them in Prowlarr; you can sync them later in
          Settings.
        </p>
      )}

      <div className="auth-actions">
        <button className="onboarding-search-cta" disabled={activity !== 'idle'} onClick={onFinish}>
          <span>{activity === 'saving' ? 'Saving…' : 'Let’s start searching'}</span>
          <ArrowRight size={22} />
        </button>
      </div>
    </>
  );
}

type Stage =
  | { name: 'loading' }
  | { name: 'intro' }
  | { name: 'setup' }
  | { name: 'login' }
  | { name: 'preferences' }
  | { name: 'connection'; check: ConnectionCheck; preview?: boolean }
  | { name: 'trackers'; activity: TrackersActivity }
  /** Onboarding is saved; its last step fades out before the app appears. */
  | { name: 'leaving' }
  | { name: 'app'; arriving: boolean };

/** Stages from which an expired session leads back to signing in. */
const SIGNED_IN_STAGES = ['preferences', 'connection', 'trackers', 'leaving', 'app'];

function Gate() {
  const [stage, setStage] = useState<Stage>({ name: 'loading' });
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);

  const [trackers, setTrackers] = useState<DiscoveredTracker[]>([]);
  const [excluded, setExcluded] = useState<number[]>([]);
  const [important, setImportant] = useState<number[]>([]);

  /** Bumped whenever a stage is entered, so work started in an earlier one can't move the gate. */
  const visit = useRef(0);
  const stageName = useRef<Stage['name']>('loading');

  function show(next: Stage) {
    stageName.current = next.name;
    setStage(next);
  }

  /** Enters a stage. The returned function applies a change only while no other was entered. */
  function enter(next: Stage) {
    const current = ++visit.current;
    show(next);
    setError('');
    return (change: () => void) => {
      if (visit.current !== current) return false;
      change();
      return true;
    };
  }

  const arriving = stage.name === 'app' && stage.arriving;
  useEffect(() => {
    if (!arriving) return;
    const timer = setTimeout(() => show({ name: 'app', arriving: false }), 500);
    return () => clearTimeout(timer);
  }, [arriving]);

  async function refreshStatus() {
    const during = enter({ name: 'loading' });
    try {
      const next: AuthStatus = await authRequest('status');
      during(() => {
        setCsrf(next.csrf || '');
        setStatus(next);
        if (next.setup) enter({ name: 'intro' });
        else if (!next.authenticated) enter({ name: 'login' });
        else void openSession(next);
      });
    } catch (err) {
      during(() => setError(err instanceof Error ? err.message : 'Could not connect'));
    }
  }

  useEffect(() => {
    void refreshStatus();
    const onSessionExpired = () => {
      if (!SIGNED_IN_STAGES.includes(stageName.current)) return;
      setCsrf('');
      setPassword('');
      setStatus((prev) => (prev ? { ...prev, authenticated: false } : prev));
      enter({ name: 'login' });
    };
    window.addEventListener('auth-required', onSessionExpired);
    return () => window.removeEventListener('auth-required', onSessionExpired);
  }, []);

  async function openSession(session: AuthStatus) {
    const during = enter({ name: 'preferences' });
    try {
      await loadPreferences();
      during(() => {
        setExcluded(JSON.parse(preferences.getItem('xseek-match-excluded-trackers') || '[]'));
        setImportant(JSON.parse(preferences.getItem('xseek-match-important') || '[]'));
        if (session.onboarded) enter({ name: 'app', arriving: false });
        else if (session.step === 'trackers') void reviewTrackers();
        else void checkConnection();
      });
    } catch {
      during(() => setError('Could not load preferences. Reload to retry.'));
    }
  }

  /** Discovers indexers and warms their icons so step 3 opens complete; failures are retried there. */
  async function syncIndexers(): Promise<void> {
    const response = await authFetch('/api/match/indexers');
    const data = await responseJson(response);
    if (!response.ok) throw new Error(data.error || 'Could not load indexers.');
    const discovered: DiscoveredTracker[] = data.trackers;
    setTrackers(discovered);
    await warmIndexerIcons(discovered.flatMap((tracker) => (tracker.icon ? [tracker.icon] : [])));
  }

  async function checkConnection() {
    const during = enter({ name: 'connection', check: { state: 'checking' } });
    const update = (check: ConnectionCheck) => during(() => show({ name: 'connection', check }));
    // The handshake always plays for a moment, even when Prowlarr answers instantly.
    const minimumWait = new Promise((resolve) => setTimeout(resolve, MIN_CONNECTION_CHECK_MS));
    try {
      const result: ConnectionProbeResult = await authRequest('connection', {});
      if (result.ok) {
        update({ state: 'syncing' });
        await syncIndexers().catch(() => {});
      }
      await minimumWait;
      update(
        result.ok
          ? { state: 'connected', count: result.count }
          : {
              state: 'failed',
              message: result.error || CONNECTION_FAILED,
              missing: result.missing,
            },
      );
    } catch (err) {
      await minimumWait;
      update({ state: 'failed', message: err instanceof Error ? err.message : CONNECTION_FAILED });
    }
  }

  function previewFailure() {
    enter({ name: 'connection', check: MOCK_CONNECTION_FAILURE, preview: true });
  }

  async function retryPreview() {
    const during = enter({ name: 'connection', check: { state: 'checking' }, preview: true });
    await new Promise((resolve) => setTimeout(resolve, MIN_CONNECTION_CHECK_MS));
    during(previewFailure);
  }

  async function reviewTrackers() {
    const during = enter({ name: 'trackers', activity: 'discovering' });
    try {
      await authRequest('onboarding', { stage: 'trackers' });
      if (!trackers.length) await syncIndexers();
    } catch {
      during(() => setError('Could not discover trackers. Reload to retry.'));
    }
    during(() => show({ name: 'trackers', activity: 'idle' }));
  }

  async function submitCredentials(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      const next: AuthStatus = await authRequest(status?.setup ? 'setup' : 'login', {
        username,
        password,
        remember,
      });
      setCsrf(next.csrf || '');
      setStatus(next);
      setPassword('');
      void openSession(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not sign in');
    } finally {
      setSubmitting(false);
    }
  }

  async function finishOnboarding() {
    const during = enter({ name: 'trackers', activity: 'saving' });
    try {
      void preferences.setItem('xseek-match-excluded-trackers', JSON.stringify(excluded));
      void preferences.setItem('xseek-match-important', JSON.stringify(important));
      void preferences.setItem('xseek-match-page', 'search');
      if (!(await preferences.flush())) throw new Error('Preference flush failed');
      await authRequest('onboarding', {});
      await loadPreferences();
      during(() => setStatus((prev) => (prev ? { ...prev, onboarded: true } : prev)));
      const animate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (animate) {
        during(() => show({ name: 'leaving' }));
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      during(() => show({ name: 'app', arriving: animate }));
    } catch {
      during(() => {
        show({ name: 'trackers', activity: 'idle' });
        setError('Could not save setup. Your account is safe; please retry.');
      });
    }
  }

  if (stage.name === 'app') {
    return (
      <>
        <div className={stage.arriving ? 'onboarding-arrival' : undefined}>
          <App />
        </div>
        {import.meta.env.DEV && <DebugCorner authenticated onPreview={previewFailure} />}
      </>
    );
  }

  const heading = {
    loading: '',
    intro: '',
    setup: 'Create your account',
    login: 'Sign in',
    preferences: '',
    connection: 'Connect to Prowlarr',
    trackers: 'Configure your indexers',
    leaving: 'Configure your indexers',
  }[stage.name];
  const setupStep = { setup: 1, connection: 2, trackers: 3, leaving: 3 }[stage.name as string];
  const onTrackers = stage.name === 'trackers' || stage.name === 'leaving';

  return (
    <main
      className={`auth-shell ${onTrackers ? 'auth-shell-wide' : ''} ${stage.name === 'leaving' ? 'auth-leaving' : ''}`}
    >
      <div className="auth-abstract" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <a className="auth-brand auth-xm" href="/" aria-label="xseek match">
        x<span>m</span>
      </a>
      {import.meta.env.DEV && (
        <DebugCorner authenticated={Boolean(status?.authenticated)} onPreview={previewFailure} />
      )}

      <section className="auth-card">
        {import.meta.env.DEV && stage.name === 'connection' && stage.preview && (
          <div className="connection-preview-note">
            <span>Development preview · Connection failure</span>
            <button onClick={() => void refreshStatus()}>Exit preview</button>
          </div>
        )}

        {stage.name === 'login' && <XmCollapseMark className="signin-xm" />}
        {heading && (
          <div className="auth-card-heading">
            <h1>{heading}</h1>
            {setupStep && <SetupSteps current={setupStep} />}
          </div>
        )}

        <div key={onTrackers ? 'trackers' : stage.name} className="auth-step-enter">
          {stage.name === 'loading' ? (
            <>
              <h1>Connecting…</h1>
              {error && (
                <>
                  <p role="alert">{error}</p>
                  <button onClick={() => void refreshStatus()}>Retry</button>
                </>
              )}
            </>
          ) : stage.name === 'intro' ? (
            <div className="onboarding-intro">
              <XmCollapseMark className="intro-xm" />
              <h1>xseek match</h1>
              <p>Optimize your grabs across all your indexers</p>
              <button className="onboarding-search-cta" onClick={() => enter({ name: 'setup' })}>
                <span>Let’s get started</span>
                <ArrowRight size={21} />
              </button>
            </div>
          ) : stage.name === 'setup' || stage.name === 'login' ? (
            <>
              {stage.name === 'login' && status?.oidc?.loginAvailable && (
                <button
                  className="auth-primary"
                  disabled={submitting}
                  onClick={() => {
                    setSubmitting(true);
                    void authRequest('oidc/login', {})
                      .then((result) => location.assign(result.url))
                      .catch((err: unknown) => {
                        setError(err instanceof Error ? err.message : 'Provider sign-in failed');
                        setSubmitting(false);
                      });
                  }}
                >
                  Sign in with {status.oidc.displayName}
                </button>
              )}
              <AuthCredentialsStep
                setup={stage.name === 'setup'}
                username={username}
                setUsername={setUsername}
                password={password}
                setPassword={setPassword}
                remember={remember}
                setRemember={setRemember}
                busy={submitting}
                error={error}
                onSubmit={(event) => void submitCredentials(event)}
              />
            </>
          ) : stage.name === 'preferences' ? (
            <p>{error || 'Loading your preferences…'}</p>
          ) : (
            <>
              {stage.name === 'connection' ? (
                <OnboardingConnectionStep
                  check={stage.check}
                  onReview={() => void reviewTrackers()}
                  onRetry={() => void (stage.preview ? retryPreview() : checkConnection())}
                />
              ) : (
                <OnboardingTrackersStep
                  activity={stage.name === 'leaving' ? 'saving' : stage.activity}
                  error={error}
                  trackers={trackers}
                  excluded={excluded}
                  setExcluded={setExcluded}
                  important={important}
                  setImportant={setImportant}
                  onFinish={() => void finishOnboarding()}
                />
              )}
              {error && (
                <p role="alert" className="auth-error">
                  {error}
                </p>
              )}
            </>
          )}
        </div>
      </section>
    </main>
  );
}

startTheme();
createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <Gate />
  </ErrorBoundary>,
);
