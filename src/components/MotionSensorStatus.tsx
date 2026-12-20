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
        'flex min-w-0 items-center gap-3 rounded-2xl border px-3.5 py-3 transition-colors',
        unavailable
          ? 'border-white/[0.07] bg-white/[0.035]'
          : isMotionDetected
            ? 'border-nexa-gold/40 bg-nexa-gold/10'
            : 'border-white/[0.07] bg-white/[0.05]',
      )}
    >
      <span
        className={cn(
          'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border',
          unavailable
            ? 'border-white/15 bg-white/[0.05] text-white/35'
            : isMotionDetected
              ? 'border-nexa-gold/40 bg-white/[0.05] text-gold-light'
              : 'border-white/[0.07] bg-white/[0.05] text-white/42',
        )}
        aria-hidden="true"
      >
        <Activity className="h-4 w-4" strokeWidth={1.9} />
      </span>
      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-white">{sensor.name}</p>
        <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-white/55">
          <span
            className={cn(
              'h-1.5 w-1.5 shrink-0 rounded-full',
              unavailable
                ? 'bg-white/20'
                : isMotionDetected
                  ? 'animate-pulse bg-nexa-gold shadow-[0_0_8px_rgba(212,175,55,0.8)]'
                  : 'bg-white/20',
            )}
            aria-hidden="true"
          />
          <span className="truncate">
            {sensor.room ? `${sensor.room} · ` : ''}
            {statusText}
          </span>
        </p>
      </div>
    </div>
  );
};
