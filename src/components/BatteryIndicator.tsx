import type { BatteryStatus } from '../services/homeAssistantService';
import {
  BATTERY_STATUS_META,
  formatBatteryPercentage,
} from '../services/batteryUtils';
import { cn } from './ui';

export function BatteryBadge({
  status,
  className = '',
}: {
  status: BatteryStatus;
  className?: string;
}) {
  const meta = BATTERY_STATUS_META[status];
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase leading-none tracking-[0.06em]',
        meta.badge,
        className,
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', meta.dot)} aria-hidden="true" />
      {meta.label}
    </span>
  );
}

export function BatteryProgressBar({
  percentage,
  status,
  className = '',
}: {
  percentage: number | null;
  status: BatteryStatus;
  className?: string;
}) {
  const meta = BATTERY_STATUS_META[status];
  const clamped =
    percentage === null || !Number.isFinite(percentage)
      ? 0
      : Math.min(100, Math.max(0, percentage));
  return (
    <div
      className={cn('h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]', className)}
      role="progressbar"
      aria-label="Battery level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percentage === null ? undefined : Math.round(clamped)}
      aria-valuetext={
        percentage === null ? 'Battery percentage unavailable' : formatBatteryPercentage(clamped)
      }
    >
      <span
        className={cn('block h-full rounded-full transition-[width] duration-500 ease-out', meta.bar)}
        style={{ width: `${clamped}%` }}
        aria-hidden="true"
      />
    </div>
  );
}
