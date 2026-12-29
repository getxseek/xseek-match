import { Check, LoaderCircle, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from './button';

/** Long enough to see that something ran when the work itself is almost instant. */
const MIN_RUNNING_MS = 600;
const RESULT_MS = 2000;

const CONTENT = {
  idle: 'Run now',
  running: (
    <>
      <LoaderCircle size={13} className="search-spinner" aria-hidden="true" /> Running…
    </>
  ),
  done: (
    <>
      <Check size={13} aria-hidden="true" /> Done
    </>
  ),
  failed: (
    <>
      <TriangleAlert size={13} aria-hidden="true" /> Failed
    </>
  ),
};

/** Runs a task and shows its progress and result. `onRun` resolves to whether it succeeded. */
export function RunButton({ onRun }: { onRun: () => Promise<boolean> }) {
  const [state, setState] = useState<keyof typeof CONTENT>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  async function run() {
    if (state === 'running') return;
    clearTimeout(timer.current);
    setState('running');
    const [ok] = await Promise.all([
      onRun(),
      new Promise((resolve) => setTimeout(resolve, MIN_RUNNING_MS)),
    ]);
    if (!mounted.current) return;
    setState(ok ? 'done' : 'failed');
    timer.current = setTimeout(() => setState('idle'), RESULT_MS);
  }

  // Stays focusable while running, so keyboard focus isn't lost.
  return (
    <Button
      variant="secondary"
      size="sm"
      className="run-button"
      data-state={state}
      aria-disabled={state === 'running' || undefined}
      onClick={() => void run()}
    >
      <span aria-live="polite">{CONTENT[state]}</span>
    </Button>
  );
}
