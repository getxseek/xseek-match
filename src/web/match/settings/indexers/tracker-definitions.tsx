import { useEffect, useState } from 'react';
import { RunButton } from '../../../components/ui/run-button';
import { authFetch } from '../../auth/auth-client';
import { updateTrackerDefinitions } from './tracker-abbreviations';

export async function loadTrackerDefinitions(force = false) {
  const response = await authFetch('/api/match/tracker-definitions', {
    method: force ? 'POST' : 'GET',
  });
  if (!response.ok) throw Error('Could not load tracker definitions');
  const data = await response.json();
  updateTrackerDefinitions(data.trackers);
  return data;
}

export function TrackerDefinitionsTask() {
  const [state, setState] = useState<{
      at: number;
      nextAt: number;
      trackers: unknown[];
      error: string | null;
    } | null>(null),
    [error, setError] = useState('');

  async function load(force = false) {
    try {
      const data = await loadTrackerDefinitions(force);
      setState(data);
      setError('');
      return !data.error;
    } catch {
      setError('Could not load task status.');
      return false;
    }
  }

  useEffect(() => {
    void load();
  }, []);

  return (
    <article className="info-card task-card">
      <div className="task-heading">
        <h3>Refresh tracker definitions</h3>
        <RunButton onRun={() => load(true)} />
      </div>
      <dl>
        <div>
          <dt>Refresh policy</dt>
          <dd>Every 24 hours while XM is running</dd>
        </div>
        <div>
          <dt>Last successful refresh</dt>
          <dd>{state?.at ? new Date(state.at).toLocaleString() : 'Awaiting first refresh'}</dd>
        </div>
        <div>
          <dt>Next attempt</dt>
          <dd>{state?.nextAt ? new Date(state.nextAt).toLocaleString() : 'Starting…'}</dd>
        </div>
        <div>
          <dt>Tracker definitions</dt>
          <dd>{state?.trackers.length ?? '—'}</dd>
        </div>
      </dl>
      {(state?.error || error) && (
        <p role="status" className="match-note">
          {state?.error || error}
        </p>
      )}
    </article>
  );
}
