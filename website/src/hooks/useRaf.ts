import { useEffect, useRef } from 'react';

/**
 * Runs `callback(dtSeconds, nowMs)` every animation frame while `active`.
 * The latest callback is always used without restarting the loop.
 */
export function useRaf(callback: (dt: number, now: number) => void, active = true): void {
  const cb = useRef(callback);
  cb.current = callback;

  useEffect(() => {
    if (!active) return;
    let handle = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      cb.current(dt, now);
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [active]);
}
