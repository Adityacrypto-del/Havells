import type { CSSProperties } from 'react';
import type { Stage } from './Hero';

type Role = 'center' | 'left' | 'right' | 'back';

const EASE = 'cubic-bezier(0.4,0,0.2,1)';

function roleStyle(role: Role, m: boolean): CSSProperties {
  switch (role) {
    case 'center':
      return { left: '50%', height: m ? '40%' : '60%', bottom: m ? '30%' : '17%', filter: 'blur(0px)', opacity: 1, zIndex: 20 };
    case 'left':
      return { left: m ? '10%' : '20%', height: m ? '15%' : '26%', bottom: m ? '42%' : '32%', filter: 'blur(2px)', opacity: 0.75, zIndex: 10 };
    case 'right':
      return { left: m ? '90%' : '80%', height: m ? '15%' : '26%', bottom: m ? '42%' : '32%', filter: 'blur(2px)', opacity: 0.75, zIndex: 10 };
    case 'back':
      return { left: '50%', height: m ? '12%' : '18%', bottom: m ? '45%' : '36%', filter: 'blur(4px)', opacity: 0.35, zIndex: 5 };
  }
}

/** Four items on a ring: the active stage in the middle, its neighbours left and right. */
export default function StageCarousel({ stages, activeIndex, isMobile }: { stages: Stage[]; activeIndex: number; isMobile: boolean }) {
  const n = stages.length;
  const roleOf = (i: number): Role => {
    if (i === activeIndex) return 'center';
    if (i === (activeIndex + n - 1) % n) return 'left';
    if (i === (activeIndex + 1) % n) return 'right';
    return 'back';
  };

  return (
    <div className="absolute inset-0" style={{ zIndex: 3 }}>
      {stages.map((s, i) => {
        const role = roleOf(i);
        return (
          <div
            key={s.key}
            aria-hidden={role !== 'center'}
            style={{
              position: 'absolute',
              aspectRatio: '1 / 1',
              transform: 'translateX(-50%)',
              transition: ['filter', 'opacity', 'left', 'height', 'bottom'].map(p => `${p} 650ms ${EASE}`).join(', '),
              willChange: 'transform, filter, opacity',
              ...roleStyle(role, isMobile),
            }}
          >
            <div
              aria-hidden
              className="absolute inset-[4%] rounded-full"
              style={{ background: 'radial-gradient(circle, rgba(255,255,255,0.95) 0%, rgba(255,255,255,0.75) 52%, rgba(255,255,255,0) 71%)' }}
            />
            <img
              src={s.src}
              alt={role === 'center' ? s.alt : ''}
              draggable={false}
              className="relative h-full w-full select-none object-contain p-[15%]"
              style={{ filter: 'drop-shadow(0 18px 24px rgba(0,0,0,0.22))' }}
            />
          </div>
        );
      })}
    </div>
  );
}
