import { Children, type CSSProperties, type ReactNode } from 'react';
import { useReveal } from '../hooks/useReveal';

/**
 * Fades + lifts its children into view (opacity 0→1, translateY 32px→0, 650 ms)
 * once the block enters the viewport. Each direct child is staggered by `stagger` ms.
 */
export default function Reveal({
  children,
  className = '',
  itemClassName = '',
  stagger = 80,
  delay = 0,
}: {
  children: ReactNode;
  className?: string;
  itemClassName?: string;
  stagger?: number;
  delay?: number;
}) {
  const [ref, visible] = useReveal<HTMLDivElement>();
  return (
    <div ref={ref} className={className}>
      {Children.toArray(children).map((child, i) => {
        const d = delay + i * stagger;
        const style: CSSProperties = {
          opacity: visible ? 1 : 0,
          transform: visible ? 'none' : 'translateY(32px)',
          transition: `opacity 650ms var(--ease) ${d}ms, transform 650ms var(--ease) ${d}ms`,
        };
        return (
          <div key={i} style={style} className={itemClassName}>
            {child}
          </div>
        );
      })}
    </div>
  );
}
