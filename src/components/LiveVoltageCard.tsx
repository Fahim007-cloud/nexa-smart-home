import { Zap } from 'lucide-react';
import type { DashboardVoltageInfo } from '../services/homeAssistantService';
import { cn } from './ui';

interface LiveVoltageCardProps {
  voltage: DashboardVoltageInfo | null;
}

export const LiveVoltageCard: React.FC<LiveVoltageCardProps> = ({ voltage }) => {
  const online = Boolean(
    voltage?.online && voltage.value !== null && voltage.displayValue !== null,
  );
  const source = voltage?.deviceName || 'Maadi Tube Device';
  const value = online ? voltage?.displayValue : null;
  const unit = voltage?.unit || 'V';

  return (
    <div
      data-testid="live-voltage-card"
      className="card-hover relative overflow-hidden rounded-[1.55rem] border border-white/10 bg-gradient-to-br from-ink-800/80 to-nexa-black p-4 text-white shadow-premium sm:p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <p className="text-[11px] font-semibold uppercase leading-tight tracking-[0.12em] text-white/50">
          LIVE HOME VOLTAGE
        </p>
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
          aria-hidden="true"
        >
          <Zap className="h-4 w-4" />
        </span>
      </div>

      <p
        data-testid="live-voltage-value"
        className="mt-3 font-display text-[1.85rem] font-semibold leading-none tracking-[-0.04em] tabular-nums"
        aria-live="polite"
        aria-label={
          online && value ? `Live home voltage ${value} ${unit}` : 'Live home voltage unavailable'
        }
      >
        {online && value ? (
          <>
            {value}
            <span className="ml-1.5 text-base font-medium tracking-normal text-white/55">
              {unit}
            </span>
          </>
        ) : (
          <span className="text-white/40">—</span>
        )}
      </p>

      <p className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-snug text-white/45">
        <span
          data-testid="live-voltage-status"
          className={cn(
            'inline-flex items-center gap-1.5 font-semibold uppercase tracking-[0.08em]',
            online ? 'text-emerald-300' : 'text-white/55',
          )}
        >
          <span
            className={cn(
              'h-1.5 w-1.5 shrink-0 rounded-full',
              online ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]' : 'bg-white/30',
            )}
            aria-hidden="true"
          />
          {online ? 'ONLINE' : 'UNAVAILABLE'}
        </span>
        <span aria-hidden="true">·</span>
        <span data-testid="live-voltage-source" className="min-w-0 truncate">
          {source}
        </span>
      </p>
    </div>
  );
};
