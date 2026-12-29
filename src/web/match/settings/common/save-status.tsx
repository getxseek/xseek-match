import { useEffect, useState } from 'react';
import { preferences } from './preferences';

export function SaveStatus() {
  const [status, setStatus] = useState(preferences.status),
    [retrying, setRetrying] = useState(false);

  useEffect(() => {
    const update = () => setStatus(preferences.status());
    update();
    window.addEventListener('preferences-changed', update);
    return () => window.removeEventListener('preferences-changed', update);
  }, []);

  if (status !== 'conflict' && status !== 'failed' && !retrying) return null;

  return (
    <div className="settings-toast" role="alert">
      <span>
        {status === 'conflict'
          ? 'Settings changed in another tab. Reload before editing.'
          : 'Changes are not saved. Keep this page open and retry.'}
      </span>
      {status === 'conflict' ? (
        <button onClick={() => location.reload()}>Reload</button>
      ) : (
        <button
          disabled={retrying}
          onClick={() => {
            setRetrying(true);
            void preferences.retry().finally(() => setRetrying(false));
          }}
        >
          {retrying ? 'Retrying…' : 'Retry save'}
        </button>
      )}
    </div>
  );
}
