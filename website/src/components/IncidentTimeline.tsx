import { Bell, Bot, Building2, Cpu, PhoneCall, PhoneOff, ShieldAlert, User, Wrench, type LucideIcon } from 'lucide-react';
import { fmtTime, type LogEntry } from '../lib/api';

const ICON: Record<string, LucideIcon> = {
  'customer-popup': Bell,
  'havells-notified': Building2,
  'call-placed': PhoneCall,
  'call-dry-run': PhoneCall,
  'call-failed': PhoneOff,
  'call-skipped': PhoneOff,
  escalated: ShieldAlert,
};

const LABEL: Record<string, string> = {
  'customer-popup': 'Customer popup shown',
  'havells-notified': 'Havells service notified',
  'call-placed': 'Call placed by voice agent',
  'call-dry-run': 'Call (dry run, not dialled)',
  'call-failed': 'Call failed',
  'call-skipped': 'Call not placed',
  'popup-acknowledged': 'Customer acknowledged popup',
  acknowledged: 'Service acknowledged',
  'visit-scheduled': 'Visit scheduled',
  resolved: 'Resolved',
  escalated: 'Escalated',
  reason: 'Policy',
};

function actorIcon(actor: string): LucideIcon {
  if (actor.startsWith('service')) return Wrench;
  if (actor.startsWith('customer')) return User;
  if (actor === 'device' || actor === 'simulator') return Cpu;
  return Bot;
}

export default function IncidentTimeline({ log, compact = false }: { log: LogEntry[]; compact?: boolean }) {
  const items = compact ? log.filter(l => l.action !== 'reason') : log;
  return (
    <ol className="relative flex flex-col gap-3 border-l border-current/15 pl-5">
      {items.map((l, i) => {
        const Icon = ICON[l.action] ?? actorIcon(l.actor);
        const label = LABEL[l.action] ?? (l.action.startsWith('event:') ? `Device reported ${l.action.slice(6)}` : l.action);
        const tone = l.action === 'call-failed' ? 'text-[#E31E24]' : l.action.startsWith('call') ? 'text-[#5B8DEF]' : l.action === 'havells-notified' ? 'text-[#F97316]' : '';
        return (
          <li key={i} className="relative text-sm">
            <span className={`absolute -left-[29px] top-0.5 grid h-4 w-4 place-items-center rounded-full bg-current/10 ${tone}`}>
              <Icon aria-hidden className="h-3 w-3" />
            </span>
            <p className="flex flex-wrap items-baseline gap-x-2">
              <span className={`font-medium ${tone}`}>{label}</span>
              <span className="font-mono text-[11px] opacity-50">{fmtTime(l.created_at)}</span>
            </p>
            {l.detail && <p className="mt-0.5 break-words text-xs leading-relaxed opacity-70">{l.detail}</p>}
          </li>
        );
      })}
    </ol>
  );
}
