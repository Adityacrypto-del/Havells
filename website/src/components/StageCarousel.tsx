import type { CSSProperties } from 'react';
import StageArt from './StageArt';
import type { Stage } from './Hero';

type Role = 'center' | 'left' | 'right' | 'back';

const EASE = 'cubic-bezier(0.4,0,0.2,1)';

function roleStyle(role: Role, m: boolean): CSSProperties {
  switch (role) {
    case 'center':
      return { left: '50%', height: m ? '60%' : '92%', bottom: m ? '22%' : 0, transform: `translateX(-50%) scale(${m ? 1.25 : 1.68})`, filter: 'blur(0px)', opacity: 1, zIndex: 20 };
    case 'left':
      return { left: m ? '20%' : '30%', height: m ? '16%' : '28%', bottom: m ? '32%' : '12%', transform: 'translateX(-50%) scale(1)', filter: 'blur(2px)', opacity: 0.85, zIndex: 10 };
    case 'right':
      return { left: m ? '80%' : '70%', height: m ? '16%' : '28%', bottom: m ? '32%' : '12%', transform: 'translateX(-50%) scale(1)', filter: 'blur(2px)', opacity: 0.85, zIndex: 10 };
    case 'back':
      return { left: '50%', height: m ? '13%' : '22%', bottom: m ? '32%' : '12%', transform: 'translateX(-50%) scale(1)', filter: 'blur(4px)', opacity: 1, zIndex: 5 };
  }
}

export default function StageCarousel({
  stages,
  activeIndex,
  stageProgress,
  isMobile,
  reduced,
  fg,
}: {
  stages: Stage[];
  activeIndex: number;
  stageProgress: number;
  isMobile: boolean;
  reduced: boolean;
  fg: string;
}) {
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
        const isCenter = role === 'center';
        return (
          <div
            key={s.key}
            aria-hidden
            style={{
              position: 'absolute',
              aspectRatio: '0.6 / 1',
              transformOrigin: isCenter ? 'bottom center' : 'center',
              color: fg,
              transition: ['transform', 'filter', 'opacity', 'left', 'height', 'bottom', 'color']
                .map(p => `${p} 650ms ${EASE}`)
                .join(', '),
              willChange: 'transform, filter, opacity',
              ...roleStyle(role, isMobile),
            }}
          >
            <div
              className="h-full w-full"
              style={
                isCenter && !reduced
                  ? ({
                      '--p': stageProgress,
                      transform: 'translateY(calc(var(--p) * -20px)) rotateZ(calc(var(--p) * 3deg))',
                      transformOrigin: 'bottom center',
                    } as CSSProperties)
                  : undefined
              }
            >
              {s.src ? (
                <img src={s.src} alt="" className="h-full w-full object-contain object-bottom" draggable={false} />
              ) : (
                <StageArt kind={s.art} panel={stages[activeIndex].panel} bg={stages[activeIndex].bg} />
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
