import { preferenceKeys, validPreference } from '../../../../contracts/preferences';
import { authFetch } from '../../auth/auth-client';

type SaveState = 'clean' | 'pending' | 'failed' | 'conflict';
type Entry = {
  value: string | null;
  /** The server revision this value is based on. */
  revision: number;
  state: SaveState;
  /** Values sent without a usable reply, any of which the server may already hold. */
  unconfirmed: string[];
};
type Snapshot = {
  values: Record<string, string>;
  revisions?: Record<string, number>;
  imported: boolean;
};

const entries = new Map<string, Entry>();
let queue: Promise<unknown> = Promise.resolve();

const changed = () => window.dispatchEvent(new Event('preferences-changed'));

async function readSnapshot(): Promise<Snapshot> {
  const response = await authFetch('/api/match/preferences');
  if (!response.ok) throw Error('Could not load preferences');
  return response.json();
}

/** Loads the server's values. Edits that have not reached the server yet are kept and sent again. */
export async function loadPreferences() {
  let snapshot = await readSnapshot();
  if (!snapshot.imported) {
    const legacy: Record<string, string> = {};
    for (const key of preferenceKeys)
      try {
        const value = (
          key.endsWith('-page') || key.endsWith('-category') ? sessionStorage : localStorage
        ).getItem(key);
        if (value !== null && validPreference(key, value)) legacy[key] = value;
      } catch {}
    const imported = await authFetch('/api/match/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: legacy }),
    });
    if (!imported.ok) throw Error('Could not import preferences');
    snapshot = await imported.json();
  }
  for (const [key, entry] of entries)
    if (entry.state === 'clean' && entry.revision <= (snapshot.revisions?.[key] || 0))
      entries.delete(key);
  for (const [key, value] of Object.entries(snapshot.values)) {
    if (!entries.has(key))
      entries.set(key, {
        value,
        revision: snapshot.revisions?.[key] || 0,
        state: 'clean',
        unconfirmed: [],
      });
  }
  for (const [key, entry] of entries) if (entry.state !== 'clean') void save(key);
  changed();
}

/** After a rejected revision: did the server refuse a stale edit, or already take ours? */
async function reconcile(key: string, entry: Entry): Promise<'saved' | 'resend' | 'conflict'> {
  const snapshot = await readSnapshot();
  const stored = snapshot.values[key];
  const revision = snapshot.revisions?.[key] || 0;
  if (stored !== undefined && stored === entry.value) {
    entry.revision = revision;
    return 'saved';
  }
  if (
    stored !== undefined &&
    entry.unconfirmed.includes(stored) &&
    revision === entry.revision + 1
  ) {
    entry.revision = revision;
    return 'resend';
  }
  return 'conflict';
}

/** Sends the newest value of `key`; resolves to whether it is stored. */
async function send(key: string): Promise<boolean> {
  const entry = entries.get(key);
  if (!entry || entry.state === 'clean') return true;
  const value = entry.value!;
  try {
    const response = await authFetch('/api/match/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: { [key]: value }, expected: { [key]: entry.revision } }),
    });
    if (response.status === 409) {
      const outcome = await reconcile(key, entry);
      entry.unconfirmed = [];
      if (outcome === 'resend') return await send(key);
      entry.state = outcome === 'saved' ? 'clean' : 'conflict';
      return outcome === 'saved';
    }
    if (!response.ok) {
      if (entry.value === value) entry.state = 'failed';
      return false;
    }
    const snapshot: Snapshot = await response.json();
    entry.revision = snapshot.revisions?.[key] || 0;
    entry.unconfirmed = [];
    // An edit made meanwhile stays pending; its own save is already queued.
    if (entry.value === value) entry.state = 'clean';
    return true;
  } catch {
    entry.unconfirmed.push(value);
    if (entry.value === value) entry.state = 'failed';
    return false;
  }
}

/** Queues a save. Saves run one at a time and always send the value current at that moment. */
function save(key: string): Promise<boolean> {
  entries.get(key)!.state = 'pending';
  const task = queue.then(async () => {
    const saved = await send(key);
    changed();
    return saved;
  });
  queue = task;
  return task;
}

function unsavedKeys(): string[] {
  return [...entries].filter(([, entry]) => entry.state !== 'clean').map(([key]) => key);
}

export const preferences = {
  async flush() {
    await queue;
    return unsavedKeys().length === 0;
  },
  getItem(key: string) {
    return entries.get(key)?.value ?? null;
  },
  /** Applies the value now; resolves to whether the server stored it. Never throws. */
  setItem(key: string, value: string): Promise<boolean> {
    if (!validPreference(key, value)) return Promise.resolve(false);
    let entry = entries.get(key);
    if (entry?.value === value && entry.state === 'clean') return Promise.resolve(true);
    if (!entry) {
      entry = { value: null, revision: 0, state: 'clean', unconfirmed: [] };
      entries.set(key, entry);
    }
    entry.value = value;
    const task = save(key);
    changed();
    return task;
  },
  isDirty(key: string) {
    return (entries.get(key)?.state ?? 'clean') !== 'clean';
  },
  /** The most serious state of any preference. */
  status(): SaveState {
    const states = new Set([...entries.values()].map((entry) => entry.state));
    return (
      (['conflict', 'failed', 'pending'] as const).find((state) => states.has(state)) ?? 'clean'
    );
  },
  async retry() {
    await Promise.all(unsavedKeys().map(save));
    return unsavedKeys().length === 0;
  },
};
