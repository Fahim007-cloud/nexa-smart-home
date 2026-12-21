import { Activity } from 'lucide-react';
import type { MotionSensorState } from '../services/homeAssistantService';
import { cn } from './ui';

interface MotionSensorStatusProps {
  sensor: MotionSensorState;
}

export const MotionSensorStatus: React.FC<MotionSensorStatusProps> = ({ sensor }) => {
  const unavailable = sensor.unavailable === true;
  const isMotionDetected = !unavailable && sensor.motionDetected;

  const statusText = unavailable ? 'Unavailable' : isMotionDetected ? 'Motion detected' : 'Clear';

  return (
    <div
      className={cn(
        'flex min-w-0 flex-col rounded-2xl border p-2.5 transition-colors sm:p-3',
        unavailable
          ? 'border-white/[0.07] bg-white/[0.035]'
          : isMotionDetected
            ? 'border-nexa-gold/40 bg-nexa-gold/10'
            : 'border-white/[0.07] bg-white/[0.05]',
      )}
    >
      <div className="flex items-center justify-between gap-1.5">
        <span
          className={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border sm:h-8 sm:w-8 sm:rounded-xl',
            unavailable
              ? 'border-white/15 bg-white/[0.05] text-white/35'
              : isMotionDetected
                ? 'border-nexa-gold/40 bg-white/[0.05] text-gold-light'
                : 'border-white/[0.07] bg-white/[0.05] text-white/42',
          )}
          aria-hidden="true"
        >
          <Activity className="h-3.5 w-3.5 sm:h-4 sm:w-4" strokeWidth={1.9} />
        </span>
        <span
          className={cn(
            'inline-flex min-w-0 items-center gap-1 text-[9px] font-semibold leading-tight sm:gap-1.5 sm:text-[10px]',
            unavailable
              ? 'text-white/40'
              : isMotionDetected
                ? 'text-gold-light'
                : 'text-white/65',
          )}
        >
          <span
            className={cn(
              'h-1.5 w-1.5 shrink-0 rounded-full',
              unavailable
                ? 'bg-white/20'
                : isMotionDetected
                  ? 'animate-pulse bg-nexa-gold shadow-[0_0_8px_rgba(212,175,55,0.8)]'
                  : 'bg-emerald-400/70',
            )}
            aria-hidden="true"
          />
          <span className="min-w-0 truncate">{statusText}</span>
        </span>
      </div>
      <p
        className="mt-2 line-clamp-2 break-words text-xs font-medium leading-snug text-white sm:text-sm"
        title={sensor.name}
      >
        {sensor.name}
      </p>
      {sensor.room && (
        <p className="mt-0.5 truncate text-[10px] text-white/45 sm:text-[11px]" title={sensor.room}>
          {sensor.room}
        </p>
      )}
    </div>
  );
};
