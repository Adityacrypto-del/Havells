import { useEffect, useState } from 'react';

/** Counts 0 → target over `duration` ms (ease-out) whenever `key` changes. */
export function useCountUp(target: number, key: unknown, duration = 650, instant = false): number {
  const [value, setValue] = useState(instant ? target : 0);

  useEffect(() => {
    if (instant) {
      setValue(target);
      return;
    }
    let handle = 0;
    const start = performance.now();
    setValue(0);
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setValue(target * eased);
      if (t < 1) handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [target, key, duration, instant]);

  return value;
}
