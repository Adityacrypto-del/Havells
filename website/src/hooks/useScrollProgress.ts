import { RefObject, useEffect, useRef, useState } from 'react';

export interface ScrollProgress {
  /** 0..1 across the pinned wrapper */
  progress: number;
  /** absolute document offset of the wrapper top (cached, not read during scroll) */
  top: number;
  /** scrollable distance = wrapper height - viewport height */
  span: number;
}

/**
 * Progress through a tall wrapper. Geometry is measured on mount/resize only;
 * the scroll handler reads nothing but window.scrollY and is rAF-throttled.
 */
export function useScrollProgress(ref: RefObject<HTMLElement>): ScrollProgress {
  const [state, setState] = useState<ScrollProgress>({ progress: 0, top: 0, span: 1 });
  const geo = useRef({ top: 0, span: 1 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let frame = 0;

    const update = () => {
      frame = 0;
      const { top, span } = geo.current;
      const p = Math.min(Math.max(window.scrollY - top, 0), span) / span;
      setState(prev => (prev.progress === p && prev.top === top && prev.span === span ? prev : { progress: p, top, span }));
    };
    const measure = () => {
      const rect = el.getBoundingClientRect();
      geo.current = {
        top: rect.top + window.scrollY,
        span: Math.max(1, el.offsetHeight - window.innerHeight),
      };
      update();
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [ref]);

  return state;
}
