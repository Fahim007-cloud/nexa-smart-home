import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Battery,
  CheckCircle2,
  ChevronDown,
  Clock,
  Gauge,
  History,
  MapPin,
  RefreshCw,
  Search,
} from 'lucide-react';
import {
  DEFAULT_BATTERY_THRESHOLDS,
  haClient,
  getBatteries,
  getBatteryHistory,
  type BatteryDevice,
  type BatteryHistoryPoint,
  type BatteryHistoryResponse,
  type BatteryStatus,
  type BatterySummary,
  type BatteryThresholds,
} from '../services/homeAssistantService';
import {
  BATTERY_STATUS_META,
  batteryUnavailableLabel,
  formatBatteryPercentage,
  updateBatteryDeviceFromState,
} from '../services/batteryUtils';
import { BatteryBadge, BatteryProgressBar } from '../components/BatteryIndicator';
import { Alert, Button, PageIntro, cn } from '../components/ui';

type StatusFilter = 'all' | BatteryStatus;
type SortKey = 'lowest' | 'highest' | 'name' | 'room' | 'updated';

const STATUS_OPTIONS: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'good', label: 'Good' },
  { key: 'medium', label: 'Medium' },
  { key: 'low', label: 'Low' },
  { key: 'critical', label: 'Critical' },
  { key: 'unavailable', label: 'Unavailable' },
];

const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: 'lowest', label: 'Lowest battery first' },
  { key: 'highest', label: 'Highest battery first' },
  { key: 'updated', label: 'Recently updated' },
  { key: 'room', label: 'Room' },
  { key: 'name', label: 'Device name' },
];

const PAGE_SIZE = 12;

type SummaryTone = 'gold' | 'good' | 'medium' | 'low' | 'critical' | 'unavailable';

const SUMMARY_TONES: Record<SummaryTone, { iconBox: string; value: string }> = {
  gold: { iconBox: 'border-nexa-gold/25 bg-nexa-gold/10 text-gold-light', value: 'text-white' },
  good: {
    iconBox: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-300',
    value: 'text-emerald-300',
  },
  medium: {
    iconBox: 'border-amber-300/25 bg-amber-300/[0.08] text-amber-100/85',
    value: 'text-amber-100/85',
  },
  low: {
    iconBox: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
    value: 'text-amber-300',
  },
  critical: {
    iconBox: 'border-red-400/30 bg-red-400/10 text-red-300',
    value: 'text-red-300',
  },
  unavailable: {
    iconBox: 'border-white/10 bg-white/[0.04] text-white/45',
    value: 'text-white/55',
  },
};

function formatDateTime(value?: string | null): string {
  if (!value) return 'No update recorded';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatThreshold(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

function formatChange(delta: number): string {
  if (delta === 0) return 'No change';
  const rounded = Math.round(delta * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded}%`;
}

function formatSignedPercent(delta: number): string {
  const rounded = Math.round(delta * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded}%`;
}

function sortBatteryDevices(devices: BatteryDevice[], sortBy: SortKey): BatteryDevice[] {
  const copy = [...devices];
  const byName = (a: BatteryDevice, b: BatteryDevice) =>
    a.deviceName.localeCompare(b.deviceName, undefined, { sensitivity: 'base' });
  switch (sortBy) {
    case 'lowest':
      return copy.sort((a, b) => {
        if (a.percentage === null && b.percentage === null) return byName(a, b);
        if (a.percentage === null) return 1;
        if (b.percentage === null) return -1;
        if (a.percentage !== b.percentage) return a.percentage - b.percentage;
        return byName(a, b);
      });
    case 'highest':
      return copy.sort((a, b) => {
        if (a.percentage === null && b.percentage === null) return byName(a, b);
        if (a.percentage === null) return 1;
        if (b.percentage === null) return -1;
        if (a.percentage !== b.percentage) return b.percentage - a.percentage;
        return byName(a, b);
      });
    case 'updated':
      return copy.sort((a, b) => {
        if (!a.lastUpdated && !b.lastUpdated) return byName(a, b);
        if (!a.lastUpdated) return 1;
        if (!b.lastUpdated) return -1;
        return b.lastUpdated.localeCompare(a.lastUpdated) || byName(a, b);
      });
    case 'room':
      return copy.sort(
        (a, b) =>
          (a.room || '~').localeCompare(b.room || '~', undefined, { sensitivity: 'base' }) ||
          byName(a, b),
      );
    case 'name':
    default:
      return copy.sort(byName);
  }
}

function deriveSummary(
  summary: BatterySummary | null,
  devices: BatteryDevice[],
  thresholds: BatteryThresholds,
): BatterySummary | null {
  if (!summary) return null;
  const count = (status: BatteryStatus) =>
    devices.filter((device) => device.status === status).length;
  const unavailable = count('unavailable');
  return {
    ...summary,
    totalBatteryPowered: devices.length,
    withPercentageValue: devices.filter((device) => device.percentage !== null).length,
    voltageOnly: devices.filter(
      (device) =>
        device.percentage === null && device.voltage !== null && !device.lowBatteryIndicator?.active,
    ).length,
    withLowBatteryIndicator: devices.filter((device) => device.lowBatteryIndicator !== null).length,
    unavailableBatteryInfo: unavailable,
    good: count('good'),
    medium: count('medium'),
    low: count('low'),
    critical: count('critical'),
    unavailable,
    thresholds,
  };
}

interface ChartPoint {
  x: number;
  y: number;
  percentage: number;
  timestamp: string;
}

function formatAxisTime(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function BatteryHistoryChart({ points }: { points: BatteryHistoryPoint[] }) {
  const numericCount = points.filter((point) => point.percentage !== null).length;
  if (numericCount === 0) return null;

  const width = 640;
  const height = 190;
  const padLeft = 40;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 28;
  const innerWidth = width - padLeft - padRight;
  const innerHeight = height - padTop - padBottom;

  const times = points.map((point) => new Date(point.timestamp).getTime());
  const validTimes = times.filter((time) => Number.isFinite(time));
  const minTime = validTimes.length ? Math.min(...validTimes) : 0;
  const maxTime = validTimes.length ? Math.max(...validTimes) : 0;

  const xFor = (index: number): number => {
    const time = times[index];
    if (maxTime === minTime || time === undefined || !Number.isFinite(time)) {
      return padLeft + (points.length <= 1 ? innerWidth / 2 : (index / (points.length - 1)) * innerWidth);
    }
    return padLeft + ((time - minTime) / (maxTime - minTime)) * innerWidth;
  };
  const yFor = (percentage: number): number =>
    padTop + (1 - Math.min(100, Math.max(0, percentage)) / 100) * innerHeight;

  const segments: ChartPoint[][] = [];
  const dots: ChartPoint[] = [];
  let current: ChartPoint[] = [];

  points.forEach((point, index) => {
    if (point.percentage !== null) {
      const chartPoint: ChartPoint = {
        x: xFor(index),
        y: yFor(point.percentage),
        percentage: point.percentage,
        timestamp: point.timestamp,
      };
      current.push(chartPoint);
      dots.push(chartPoint);
    } else if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  });
  if (current.length > 0) segments.push(current);

  const latest = dots[dots.length - 1];
  const firstNumeric = points.find((point) => point.percentage !== null);
  const lastNumeric = [...points].reverse().find((point) => point.percentage !== null);
  const firstTime = firstNumeric ? new Date(firstNumeric.timestamp).getTime() : NaN;
  const lastTime = lastNumeric ? new Date(lastNumeric.timestamp).getTime() : NaN;

  return (
    <div className="mt-3 rounded-2xl border border-white/[0.06] bg-[#141414] p-2 sm:p-3">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-44 w-full"
        role="img"
        aria-label="Battery percentage history chart"
      >
        {[0, 25, 50, 75, 100].map((value) => (
          <g key={value}>
            <line
              x1={padLeft}
              x2={width - padRight}
              y1={yFor(value)}
              y2={yFor(value)}
              stroke="rgba(255,255,255,0.07)"
              strokeWidth="1"
            />
            <text
              x={padLeft - 8}
              y={yFor(value) + 3}
              textAnchor="end"
              fontSize="9"
              fill="rgba(255,255,255,0.38)"
            >
              {value}%
            </text>
          </g>
        ))}
        {segments.map((segment, index) =>
          segment.length > 1 ? (
            <polyline
              key={`segment-${index}`}
              points={segment.map((point) => `${point.x},${point.y}`).join(' ')}
              fill="none"
              stroke="#D4AF37"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ) : null,
        )}
        {latest && (
          <line
            x1={latest.x}
            y1={latest.y}
            x2={latest.x}
            y2={padTop + innerHeight}
            stroke="rgba(212,175,55,0.25)"
            strokeDasharray="3 3"
          />
        )}
        {dots.map((point, index) => (
          <circle
            key={`${point.timestamp}-${index}`}
            cx={point.x}
            cy={point.y}
            r={index === dots.length - 1 ? 4 : 2.5}
            fill={index === dots.length - 1 ? '#E5C661' : '#D4AF37'}
            stroke="#141414"
            strokeWidth="1.5"
          >
            <title>{`${formatBatteryPercentage(point.percentage)} · ${formatDateTime(point.timestamp)}`}</title>
          </circle>
        ))}
        {points.length > 1 && minTime !== maxTime && Number.isFinite(firstTime) && (
          <text x={padLeft} y={height - 8} fontSize="9" fill="rgba(255,255,255,0.4)">
            {formatAxisTime(firstTime)}
          </text>
        )}
        {points.length > 1 && minTime !== maxTime && Number.isFinite(lastTime) && (
          <text
            x={width - padRight}
            y={height - 8}
            textAnchor="end"
            fontSize="9"
            fill="rgba(255,255,255,0.4)"
          >
            {formatAxisTime(lastTime)}
          </text>
        )}
      </svg>
    </div>
  );
}

function BatteryHistoryPanel({ device }: { device: BatteryDevice }) {
  const [hours, setHours] = useState(24);
  const [data, setData] = useState<BatteryHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const entityId = device.batteryEntityId;

  useEffect(() => {
    if (!entityId) return;
    let active = true;
    getBatteryHistory(entityId, hours)
      .then((response) => {
        if (active) setData(response);
      })
      .catch((err: any) => {
        if (active) setError(err?.message || 'Could not load battery history');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [entityId, hours, reloadKey]);

  const loadRange = (nextHours: number) => {
    if (nextHours === hours) return;
    setHours(nextHours);
    setLoading(true);
    setError(null);
    setData(null);
  };

  const retry = () => {
    setLoading(true);
    setError(null);
    setData(null);
    setReloadKey((key) => key + 1);
  };

  if (!entityId) return null;

  const numeric = data
    ? data.points.filter(
        (point): point is BatteryHistoryPoint & { percentage: number } => point.percentage !== null,
      )
    : [];
  const first = numeric[0];
  const last = numeric[numeric.length - 1];
  const change = first && last ? last.percentage - first.percentage : null;
  const rows = numeric
    .map((point, index) => ({
      ...point,
      previous: index > 0 ? numeric[index - 1] : undefined,
    }))
    .reverse()
    .slice(0, 25);

  return (
    <div className="mt-4 rounded-2xl border border-white/[0.07] bg-[#101010] p-3.5 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <History className="h-3.5 w-3.5 text-gold-light" aria-hidden="true" />
          <h5 className="font-display text-xs font-semibold text-white">Battery history</h5>
        </div>
        <div className="flex items-center gap-1.5">
          {[
            { value: 24, label: '24h' },
            { value: 168, label: '7d' },
          ].map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => loadRange(option.value)}
              aria-pressed={hours === option.value}
              className={cn(
                'inline-flex min-h-9 items-center rounded-full border px-3 text-[11px] font-semibold transition-colors',
                hours === option.value
                  ? 'border-nexa-gold/60 bg-nexa-gold/15 text-gold-light'
                  : 'border-white/10 bg-white/[0.03] text-white/55 hover:text-white',
              )}
            >
              {option.label}
            </button>
          ))}
          <button
            type="button"
            onClick={retry}
            aria-label="Refresh battery history"
            title="Refresh battery history"
            className="flex h-9 w-9 items-center justify-center rounded-full border border-white/10 bg-white/[0.03] text-white/55 transition-colors hover:border-nexa-gold/50 hover:text-white"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="mt-3 space-y-2">
          <div className="h-36 w-full animate-pulse rounded-2xl border border-white/[0.05] bg-white/[0.05]" />
          <div className="h-3 w-1/2 animate-pulse rounded-full bg-white/[0.07]" />
        </div>
      ) : error ? (
        <div className="mt-3 flex flex-col gap-2 rounded-2xl border border-white/10 bg-white/[0.04] px-3.5 py-3 text-xs text-white/65 sm:flex-row sm:items-center sm:justify-between">
          <span>{error}</span>
          <button
            type="button"
            onClick={retry}
            className="inline-flex min-h-9 w-fit items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.04] px-3 text-[11px] font-semibold text-white hover:border-nexa-gold/50"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            Try again
          </button>
        </div>
      ) : data && data.available && numeric.length > 0 ? (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-white/50">
            <span>
              Last update{' '}
              <span className="text-white/80">{formatDateTime(data.lastUpdated || device.lastUpdated)}</span>
            </span>
            <span>
              Recorded points <span className="text-white/80">{numeric.length}</span>
            </span>
            {change !== null && (
              <span>
                Change over period{' '}
                <span
                  className={
                    change > 0
                      ? 'text-emerald-300'
                      : change < 0
                        ? 'text-amber-300'
                        : 'text-white/75'
                  }
                >
                  {formatChange(change)}
                </span>
              </span>
            )}
          </div>
          <BatteryHistoryChart points={data.points} />
          <div className="mt-3">
            <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-white/40">
              Recorded percentages
            </p>
            <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto pr-1">
              {rows.map((row, index) => {
                const delta =
                  row.previous && row.previous.percentage !== null
                    ? row.percentage - row.previous.percentage
                    : null;
                return (
                  <li
                    key={`${row.timestamp}-${index}`}
                    className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.05] bg-white/[0.03] px-3 py-2 text-[11px]"
                  >
                    <span className="text-white/55">{formatDateTime(row.timestamp)}</span>
                    <span className="flex items-center gap-2.5">
                      {delta !== null && (
                        <span
                          className={cn(
                            'tabular-nums',
                            delta > 0
                              ? 'text-emerald-300'
                              : delta < 0
                                ? 'text-amber-300'
                                : 'text-white/40',
                          )}
                        >
                          {formatSignedPercent(delta)}
                        </span>
                      )}
                      <span className="font-semibold tabular-nums text-white/85">
                        {formatBatteryPercentage(row.percentage)}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        </>
      ) : (
        <div className="mt-3 rounded-2xl border border-dashed border-white/10 bg-white/[0.02] px-4 py-6 text-center">
          <History className="mx-auto h-5 w-5 text-white/35" aria-hidden="true" />
          <p className="mt-2 font-display text-sm font-semibold text-white">
            No battery history available
          </p>
          <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-white/45">
            {data?.message ||
              'Home Assistant returned no recorded percentage changes for this device in the selected period.'}
          </p>
          <p className="mt-2 text-[11px] text-white/40">
            Last update: <span className="text-white/70">{formatDateTime(device.lastUpdated)}</span>
          </p>
        </div>
      )}
    </div>
  );
}

function BatteryDeviceCard({ device }: { device: BatteryDevice }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const meta = BATTERY_STATUS_META[device.status];
  const unavailableLabel = batteryUnavailableLabel(device);
  const borderClass =
    device.status === 'critical'
      ? 'border-red-400/30'
      : device.status === 'low'
        ? 'border-amber-400/25'
        : 'border-white/[0.08] hover:border-nexa-gold/40';

  return (
    <article
      className={cn(
        'card-hover flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-[#161616] p-4 sm:p-5',
        borderClass,
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className={cn(
              'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border bg-[#1d1d1d]',
              meta.badge,
            )}
            aria-hidden="true"
          >
            <Battery className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />
          </span>
          <div className="min-w-0">
            <h4 className="break-words font-display text-sm font-semibold leading-snug text-white sm:text-[15px]">
              {device.deviceName}
            </h4>
            <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-white/50">
              {device.room?.trim() && (
                <>
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="break-words">{device.room}</span>
                  </span>
                  <span className="text-white/25" aria-hidden="true">
                    ·
                  </span>
                </>
              )}
              <span className="break-words">{device.integration || 'Unknown integration'}</span>
            </p>
          </div>
        </div>
        <BatteryBadge status={device.status} />
      </div>

      <div className="mt-4 rounded-2xl border border-white/[0.06] bg-[#1d1d1d] p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-white/40">
              Battery level
            </p>
            {device.percentage !== null ? (
              <p
                className={cn(
                  'mt-1 font-display text-[1.8rem] font-semibold leading-none tracking-[-0.04em]',
                  meta.text,
                )}
              >
                {formatBatteryPercentage(device.percentage)}
              </p>
            ) : (
              <p className="mt-1.5 text-sm font-medium leading-snug text-white/65">
                {unavailableLabel || 'Battery information unavailable'}
              </p>
            )}
          </div>
          <span className="shrink-0 text-right text-[10px] leading-relaxed text-white/35">
            Last update
            <span className="mt-0.5 block text-[11px] text-white/60">
              {formatDateTime(device.lastUpdated)}
            </span>
          </span>
        </div>

        {device.percentage !== null && (
          <BatteryProgressBar
            percentage={device.percentage}
            status={device.status}
            className="mt-3"
          />
        )}

        {(device.voltage || device.lowBatteryIndicator) && (
          <div className="mt-3 space-y-1.5 border-t border-white/[0.06] pt-3 text-[11px]">
            {device.voltage && (
              <p className="flex items-center justify-between gap-3">
                <span className="text-white/45">Battery voltage</span>
                <span className="font-medium tabular-nums text-white/85">
                  {device.voltage.value} {device.voltage.unit}
                </span>
              </p>
            )}
            {device.lowBatteryIndicator && (
              <p className="flex items-center justify-between gap-3">
                <span className="text-white/45">Low-battery indicator</span>
                <span
                  className={cn(
                    'font-semibold',
                    device.lowBatteryIndicator.active ? 'text-amber-300' : 'text-white/70',
                  )}
                >
                  {device.lowBatteryIndicator.active ? 'On' : 'Off'}
                </span>
              </p>
            )}
          </div>
        )}

        {device.batteryEntityDisabled && (
          <p className="mt-3 text-[11px] leading-snug text-white/45">
            Battery entity is disabled in Home Assistant.
          </p>
        )}
        {!device.batteryEntityDisabled &&
          device.percentage === null &&
          device.batteryEntityAvailability === 'unavailable' && (
            <p className="mt-3 text-[11px] leading-snug text-white/45">
              Home Assistant reports the battery entity as unavailable.
            </p>
          )}
        {!device.batteryEntityDisabled &&
          device.percentage === null &&
          device.batteryEntityAvailability === 'unknown' && (
            <p className="mt-3 text-[11px] leading-snug text-amber-300/80">
              Home Assistant reports no valid battery state.
            </p>
          )}
      </div>

      <dl className="mt-4 grid grid-cols-1 gap-x-4 gap-y-2.5 border-t border-white/[0.06] pt-3.5 text-[11px] min-[420px]:grid-cols-2">
        {device.room?.trim() && (
          <div className="min-w-0">
            <dt className="text-white/40">Room</dt>
            <dd className="mt-0.5 break-words text-white/80">{device.room}</dd>
          </div>
        )}
        <div className="min-w-0">
          <dt className="flex items-center gap-1 text-white/40">
            <Clock className="h-3 w-3" aria-hidden="true" />
            Last updated
          </dt>
          <dd className="mt-0.5 break-words text-white/80">{formatDateTime(device.lastUpdated)}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-white/40">Manufacturer</dt>
          <dd className="mt-0.5 break-words text-white/80">
            {device.manufacturer || 'Not reported'}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-white/40">Model</dt>
          <dd className="mt-0.5 break-words text-white/80">{device.model || 'Not reported'}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-white/40">Integration</dt>
          <dd className="mt-0.5 break-words text-white/80">
            {device.integration || 'Not reported'}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-white/40">Firmware</dt>
          <dd className="mt-0.5 break-words text-white/80">
            {device.firmware || 'Not reported'}
          </dd>
        </div>
        {device.batteryEntityId && (
          <div className="min-w-0 min-[420px]:col-span-2">
            <dt className="text-white/40">Battery entity</dt>
            <dd className="mt-0.5 break-all font-mono text-[10px] leading-relaxed text-white/50">
              {device.batteryEntityId}
            </dd>
          </div>
        )}
        {device.voltage?.entityId && (
          <div className="min-w-0 min-[420px]:col-span-2">
            <dt className="text-white/40">Voltage source</dt>
            <dd className="mt-0.5 break-all font-mono text-[10px] leading-relaxed text-white/50">
              {device.voltage.entityId}
              {device.voltage.source === 'attribute' ? ' · battery_voltage attribute' : ''}
            </dd>
          </div>
        )}
      </dl>

      {device.batteryEntityId ? (
        <button
          type="button"
          onClick={() => setHistoryOpen((open) => !open)}
          aria-expanded={historyOpen}
          className="mt-4 inline-flex min-h-10 w-fit items-center gap-2 rounded-full border border-white/12 bg-white/[0.04] px-3.5 text-xs font-semibold text-white/75 transition-colors hover:border-nexa-gold/50 hover:text-white"
        >
          <History className="h-3.5 w-3.5" aria-hidden="true" />
          {historyOpen ? 'Hide history' : 'View history'}
          <ChevronDown
            className={cn('h-3.5 w-3.5 transition-transform', historyOpen && 'rotate-180')}
            aria-hidden="true"
          />
        </button>
      ) : (
        <p className="mt-3 text-[11px] leading-relaxed text-white/40">
          No battery percentage entity is available for history on this device.
        </p>
      )}

      {historyOpen && device.batteryEntityId && <BatteryHistoryPanel device={device} />}
    </article>
  );
}

interface RoomGroup {
  roomName: string;
  value: string;
  devices: BatteryDevice[];
  lowest: BatteryDevice;
}

export const BatteryMonitor = () => {
  const [devices, setDevices] = useState<BatteryDevice[]>([]);
  const [summary, setSummary] = useState<BatterySummary | null>(null);
  const [thresholds, setThresholds] = useState<BatteryThresholds>(DEFAULT_BATTERY_THRESHOLDS);
  const [generatedAt, setGeneratedAt] = useState<string | null>(null);
  const [registryAvailable, setRegistryAvailable] = useState(true);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [roomFilter, setRoomFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sortBy, setSortBy] = useState<SortKey>('lowest');
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);

  const thresholdsRef = useRef<BatteryThresholds>(DEFAULT_BATTERY_THRESHOLDS);

  const applyData = (data: Awaited<ReturnType<typeof getBatteries>>) => {
    setDevices(data.devices);
    setSummary(data.summary);
    setThresholds(data.thresholds);
    thresholdsRef.current = data.thresholds;
    setGeneratedAt(data.generatedAt);
    setRegistryAvailable(data.registryAvailable);
  };

  useEffect(() => {
    let active = true;

    const load = async (initial: boolean) => {
      if (initial) setLoading(true);
      try {
        const data = await getBatteries();
        if (!active) return;
        applyData(data);
        setError(null);
      } catch (err: any) {
        if (active) setError(err?.message || 'Failed to load battery data');
      } finally {
        if (active && initial) setLoading(false);
      }
    };

    void load(true);

    // Reuse the existing authenticated Home Assistant WebSocket stream.
    // No extra polling or duplicate subscriptions are created here.
    const unsubscribeState = haClient.onStateChange((data) => {
      const event = {
        entityId: data.entity_id,
        newState: data.new_state,
        attributes: data.attributes,
        timestamp: data.timestamp,
      };
      setDevices((prev) =>
        prev.map((device) =>
          updateBatteryDeviceFromState(device, event, thresholdsRef.current),
        ),
      );
    });

    const unsubscribeConnection = haClient.onConnectionChange((connected) => {
      if (connected) void load(false);
    });
    const unsubscribeInventory = haClient.onInventoryUpdate(() => {
      void load(false);
    });

    return () => {
      active = false;
      unsubscribeState();
      unsubscribeConnection();
      unsubscribeInventory();
    };
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      const data = await getBatteries(true);
      applyData(data);
    } catch (err: any) {
      setError(err?.message || 'Failed to refresh battery data');
    } finally {
      setRefreshing(false);
    }
  };

  const liveSummary = useMemo(
    () => deriveSummary(summary, devices, thresholds),
    [summary, devices, thresholds],
  );

  const rooms = useMemo(() => {
    const names = new Set(devices.map((device) => device.room).filter(Boolean));
    return Array.from(names).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }, [devices]);

  const activeAlerts = useMemo(
    () =>
      devices
        .filter((device) => device.status === 'low' || device.status === 'critical')
        .sort((a, b) => {
          const severityDelta =
            (a.status === 'critical' ? 0 : 1) - (b.status === 'critical' ? 0 : 1);
          if (severityDelta !== 0) return severityDelta;
          if (a.percentage !== null && b.percentage !== null) {
            return a.percentage - b.percentage;
          }
          return a.deviceName.localeCompare(b.deviceName, undefined, { sensitivity: 'base' });
        }),
    [devices],
  );

  const filteredDevices = useMemo(() => {
    const query = search.trim().toLowerCase();
    const filtered = devices.filter((device) => {
      if (statusFilter !== 'all' && device.status !== statusFilter) return false;
      if (roomFilter !== 'all' && device.room !== roomFilter) {
        return false;
      }
      if (!query) return true;
      const haystack = [
        device.deviceName,
        device.room,
        device.manufacturer,
        device.model,
        device.integration,
        device.batteryEntityId || '',
        device.batteryEntityName || '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
    return sortBatteryDevices(filtered, sortBy);
  }, [devices, search, roomFilter, statusFilter, sortBy]);

  const visibleDevices = filteredDevices.slice(0, visibleLimit);

  const roomGroups = useMemo<RoomGroup[]>(() => {
    const map = new Map<string, BatteryDevice[]>();
    for (const device of devices) {
      const roomName = device.room?.trim();
      if (!roomName) continue;
      const list = map.get(roomName);
      if (list) list.push(device);
      else map.set(roomName, [device]);
    }
    const groups: RoomGroup[] = [];
    for (const [roomName, list] of map) {
      const lowest = sortBatteryDevices(list, 'lowest')[0];
      if (!lowest) continue;
      groups.push({
        roomName,
        value: roomName,
        devices: list,
        lowest,
      });
    }
    return groups.sort(
      (a, b) =>
        b.devices.length - a.devices.length ||
        a.roomName.localeCompare(b.roomName, undefined, { sensitivity: 'base' }),
    );
  }, [devices]);

  const statusCounts: Record<StatusFilter, number> = {
    all: liveSummary?.totalBatteryPowered ?? 0,
    good: liveSummary?.good ?? 0,
    medium: liveSummary?.medium ?? 0,
    low: liveSummary?.low ?? 0,
    critical: liveSummary?.critical ?? 0,
    unavailable: liveSummary?.unavailable ?? 0,
  };

  const hasActiveFilters = search.trim() !== '' || roomFilter !== 'all' || statusFilter !== 'all';

  const clearFilters = () => {
    setSearch('');
    setRoomFilter('all');
    setStatusFilter('all');
    setVisibleLimit(PAGE_SIZE);
  };

  const summaryCards: {
    key: string;
    label: string;
    value: number;
    hint: string;
    tone: SummaryTone;
    icon: ReactNode;
  }[] = liveSummary
    ? [
        {
          key: 'total',
          label: 'Battery-powered',
          value: liveSummary.totalBatteryPowered,
          hint: `${liveSummary.withPercentageValue} reporting a percentage`,
          tone: 'gold',
          icon: <Battery className="h-4 w-4" />,
        },
        {
          key: 'good',
          label: 'Good',
          value: liveSummary.good,
          hint: `${formatThreshold(thresholds.goodMin)}–100%`,
          tone: 'good',
          icon: <CheckCircle2 className="h-4 w-4" />,
        },
        {
          key: 'medium',
          label: 'Medium',
          value: liveSummary.medium,
          hint: `${formatThreshold(thresholds.mediumMin)}% to below ${formatThreshold(thresholds.goodMin)}%`,
          tone: 'medium',
          icon: <Gauge className="h-4 w-4" />,
        },
        {
          key: 'low',
          label: 'Low',
          value: liveSummary.low,
          hint: `${formatThreshold(thresholds.lowMin)}% to below ${formatThreshold(thresholds.mediumMin)}%`,
          tone: 'low',
          icon: <AlertTriangle className="h-4 w-4" />,
        },
        {
          key: 'critical',
          label: 'Critical',
          value: liveSummary.critical,
          hint: `Below ${formatThreshold(thresholds.lowMin)}%`,
          tone: 'critical',
          icon: <AlertTriangle className="h-4 w-4" />,
        },
        {
          key: 'unavailable',
          label: 'Unavailable battery info',
          value: liveSummary.unavailable,
          hint: `${liveSummary.withoutBatteryInfo} device${liveSummary.withoutBatteryInfo === 1 ? '' : 's'} without battery info`,
          tone: 'unavailable',
          icon: <Battery className="h-4 w-4" />,
        },
      ]
    : [];

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="Battery health"
        title="Battery Monitor"
        description="Real battery levels from Home Assistant. NEXA never estimates a percentage or invents a reading."
        actions={
          <>
            <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs text-white/65">
              <span
                className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.55)]"
                aria-hidden="true"
              />
              Live updates
            </span>
            <Button
              variant="darkOutline"
              size="sm"
              onClick={() => void handleRefresh()}
              loading={refreshing}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Refresh
            </Button>
          </>
        }
      />

      {error && (
        <Alert role="alert" tone="dark">
          {error}
        </Alert>
      )}

      {!loading && !registryAvailable && (
        <Alert tone="dark">
          Home Assistant registry data is not available right now. Battery states are still shown,
          but device names, rooms and associations may be incomplete.
        </Alert>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 2xl:grid-cols-6">
        {loading && !liveSummary
          ? [0, 1, 2, 3, 4, 5].map((item) => (
              <div
                key={item}
                className="h-[8.5rem] animate-pulse rounded-[1.35rem] border border-white/[0.05] bg-[#1a1a1a]"
              />
            ))
          : summaryCards.map((card) => {
              const tone = SUMMARY_TONES[card.tone];
              return (
                <div
                  key={card.key}
                  className="card-hover relative min-w-0 overflow-hidden rounded-[1.35rem] border border-white/[0.08] bg-[#161616] p-4 shadow-premium"
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="min-w-0 text-[10px] font-semibold uppercase leading-tight tracking-[0.12em] text-white/50">
                      {card.label}
                    </p>
                    <span
                      className={cn(
                        'flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border',
                        tone.iconBox,
                      )}
                      aria-hidden="true"
                    >
                      {card.icon}
                    </span>
                  </div>
                  <p
                    className={cn(
                      'mt-2.5 font-display text-[1.7rem] font-semibold leading-none tracking-[-0.04em]',
                      tone.value,
                    )}
                  >
                    {card.value}
                  </p>
                  <p className="mt-2 text-[11px] leading-snug text-white/45">{card.hint}</p>
                </div>
              );
            })}
      </div>

      <section
        aria-label="Active battery alerts"
        className="rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span
              className={cn(
                'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border',
                activeAlerts.length > 0
                  ? 'border-red-400/35 bg-red-400/10 text-red-300'
                  : 'border-emerald-400/25 bg-emerald-400/10 text-emerald-300',
              )}
              aria-hidden="true"
            >
              {activeAlerts.length > 0 ? (
                <AlertTriangle className="h-4 w-4" />
              ) : (
                <CheckCircle2 className="h-4 w-4" />
              )}
            </span>
            <div>
              <h3 className="font-display text-base font-semibold text-white sm:text-lg">
                Active battery alerts
              </h3>
              <p className="mt-0.5 text-xs text-white/50">
                {activeAlerts.length > 0
                  ? `${activeAlerts.length} battery alert${activeAlerts.length === 1 ? '' : 's'} need attention`
                  : 'No active battery alerts'}
              </p>
            </div>
          </div>
          <span className="rounded-full border border-white/10 bg-white/[0.04] px-3 py-1 text-[11px] text-white/55">
            Low or critical only
          </span>
        </div>

        {activeAlerts.length === 0 ? (
          <p className="mt-4 rounded-2xl border border-white/[0.06] bg-[#101010] px-4 py-3.5 text-xs leading-relaxed text-white/50">
            Low and critical batteries will appear here with the device name, room, current
            percentage and last update. Recovery clears the alert automatically, and unchanged
            battery levels do not send repeated alerts.
          </p>
        ) : (
          <ul className="mt-4 space-y-2">
            {activeAlerts.map((device) => {
              const meta = BATTERY_STATUS_META[device.status];
              return (
                <li
                  key={device.deviceId}
                  className={cn(
                    'flex flex-col gap-2 rounded-2xl border bg-[#101010] px-4 py-3 sm:flex-row sm:items-center sm:justify-between',
                    device.status === 'critical' ? 'border-red-400/30' : 'border-amber-400/25',
                  )}
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    <AlertTriangle
                      className={cn('mt-0.5 h-4 w-4 shrink-0', meta.text)}
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white">{device.deviceName}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-white/50">
                        {device.room?.trim() && (
                          <>
                            <span className="inline-flex items-center gap-1.5">
                              <MapPin className="h-3 w-3" aria-hidden="true" />
                              {device.room}
                            </span>
                            <span className="text-white/25" aria-hidden="true">
                              ·
                            </span>
                          </>
                        )}
                        <span>
                          Last updated{' '}
                          <span className="text-white/75">{formatDateTime(device.lastUpdated)}</span>
                        </span>
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5 pl-6 sm:pl-0">
                    <span className={cn('font-display text-lg font-semibold', meta.text)}>
                      {device.percentage !== null
                        ? formatBatteryPercentage(device.percentage)
                        : meta.label}
                    </span>
                    <BatteryBadge status={device.status} />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {!loading && devices.length > 0 && roomGroups.length > 0 && (
        <section aria-label="Battery by room">
          <div className="mb-3">
            <h3 className="font-display text-base font-semibold text-white sm:text-lg">
              Battery by room
            </h3>
            <p className="mt-0.5 text-xs text-white/50">
              Select a room to filter the battery devices below.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-2.5 min-[360px]:grid-cols-2 sm:gap-3 xl:grid-cols-4">
            {roomGroups.map((group) => {
              const meta = BATTERY_STATUS_META[group.lowest.status];
              const selected = roomFilter === group.value;
              return (
                <button
                  key={group.roomName}
                  type="button"
                  onClick={() => {
                    setRoomFilter(group.value);
                    setVisibleLimit(PAGE_SIZE);
                  }}
                  aria-pressed={selected}
                  className={cn(
                    'card-hover flex min-w-0 flex-col rounded-2xl border bg-[#161616] p-3 text-left transition-colors sm:p-4',
                    selected
                      ? 'border-nexa-gold/55 ring-1 ring-nexa-gold/20'
                      : 'border-white/[0.07] hover:border-nexa-gold/35',
                  )}
                >
                  <span
                    className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-white sm:text-sm"
                    title={group.roomName}
                  >
                    <MapPin className="h-3.5 w-3.5 shrink-0 text-gold-light" aria-hidden="true" />
                    <span className="truncate">{group.roomName}</span>
                  </span>
                  <span className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
                    {group.lowest.percentage !== null ? (
                      <span
                        className={cn(
                          'font-display text-lg font-semibold leading-none sm:text-xl',
                          meta.text,
                        )}
                      >
                        {formatBatteryPercentage(group.lowest.percentage)}
                      </span>
                    ) : (
                      <span className="text-[11px] font-medium leading-snug text-white/55">
                        Battery information unavailable
                      </span>
                    )}
                    <BatteryBadge status={group.lowest.status} />
                  </span>
                  <span className="mt-1.5 break-words text-[10px] leading-snug text-white/40 sm:text-[11px]">
                    {group.devices.length} device{group.devices.length === 1 ? '' : 's'} · Lowest
                    battery: {group.lowest.deviceName}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      <div className="flex min-w-0 flex-col gap-3 rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-3.5 sm:p-4">
        <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center">
          <label className="relative min-w-0 flex-1">
            <span className="sr-only">Search battery devices</span>
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35"
              aria-hidden="true"
            />
            <input
              type="search"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setVisibleLimit(PAGE_SIZE);
              }}
              placeholder="Search device, room, model, entity…"
              className="input-dark !min-h-10 !rounded-xl !pl-9 text-xs"
            />
          </label>
          <div className="grid grid-cols-1 gap-2.5 min-[420px]:grid-cols-2 lg:flex lg:items-center">
            <label className="min-w-0">
              <span className="sr-only">Filter by room</span>
              <select
                value={roomFilter}
                onChange={(event) => {
                  setRoomFilter(event.target.value);
                  setVisibleLimit(PAGE_SIZE);
                }}
                className="input-dark !min-h-10 !rounded-xl text-xs lg:w-44"
              >
                <option value="all">All rooms</option>
                {rooms.map((room) => (
                  <option key={room} value={room}>
                    {room}
                  </option>
                ))}
              </select>
            </label>
            <label className="min-w-0">
              <span className="sr-only">Sort battery devices</span>
              <select
                value={sortBy}
                onChange={(event) => {
                  setSortBy(event.target.value as SortKey);
                  setVisibleLimit(PAGE_SIZE);
                }}
                className="input-dark !min-h-10 !rounded-xl text-xs lg:w-52"
              >
                {SORT_OPTIONS.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        <div className="flex gap-2 overflow-x-auto pb-1 no-scrollbar sm:flex-wrap sm:overflow-visible sm:pb-0">
          {STATUS_OPTIONS.map((option) => {
            const selected = statusFilter === option.key;
            return (
              <button
                key={option.key}
                type="button"
                onClick={() => {
                  setStatusFilter(option.key);
                  setVisibleLimit(PAGE_SIZE);
                }}
                aria-pressed={selected}
                className={cn(
                  'inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition-all duration-200',
                  selected
                    ? 'border-nexa-gold/60 bg-nexa-gold/15 text-gold-light'
                    : 'border-white/10 bg-white/[0.03] text-white/60 hover:border-white/20 hover:text-white',
                )}
              >
                {option.label}
                <span
                  className={cn(
                    'tabular-nums',
                    selected ? 'text-gold-light/70' : 'text-white/35',
                  )}
                >
                  {statusCounts[option.key]}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-white/40">
          <span>
            {filteredDevices.length} of {devices.length} battery device
            {devices.length === 1 ? '' : 's'}
            {sortBy === 'lowest' ? ' · lowest battery first' : ''}
          </span>
          <span>{generatedAt ? `Synced ${formatDateTime(generatedAt)}` : 'Live via Home Assistant'}</span>
        </div>
      </div>

      {loading ? (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {[0, 1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-[19rem] animate-pulse rounded-2xl border border-white/[0.05] bg-[#1a1a1a]"
            />
          ))}
        </div>
      ) : devices.length === 0 ? (
        <div className="rounded-[1.55rem] border border-dashed border-white/10 bg-[#101010] px-5 py-10 text-center">
          <Battery className="mx-auto h-5 w-5 text-white/35" aria-hidden="true" />
          <p className="mt-3 font-display text-sm font-semibold text-white">
            No battery-powered devices found
          </p>
          <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-white/45">
            NEXA uses only real battery information reported by Home Assistant. Battery-powered
            devices appear here automatically when Home Assistant exposes them.
          </p>
        </div>
      ) : filteredDevices.length === 0 ? (
        <div className="rounded-[1.55rem] border border-dashed border-white/10 bg-[#101010] px-5 py-10 text-center">
          <Search className="mx-auto h-5 w-5 text-white/35" aria-hidden="true" />
          <p className="mt-3 font-display text-sm font-semibold text-white">
            No battery devices match these filters
          </p>
          <p className="mt-1 text-xs text-white/45">
            Try a different search, room or battery status.
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="mt-4 inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.05] px-5 text-sm font-semibold text-white transition-colors hover:border-nexa-gold hover:bg-nexa-gold/10"
            >
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {visibleDevices.map((device) => (
              <BatteryDeviceCard key={device.deviceId} device={device} />
            ))}
          </div>
          {visibleDevices.length < filteredDevices.length && (
            <div className="flex flex-col items-center gap-2">
              <button
                type="button"
                onClick={() => setVisibleLimit((limit) => limit + PAGE_SIZE)}
                className="inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.04] px-5 text-xs font-semibold text-white transition-colors hover:border-nexa-gold/50 hover:bg-nexa-gold/10"
              >
                Show more battery devices ({filteredDevices.length - visibleDevices.length} remaining)
              </button>
              <p className="text-[11px] text-white/35">
                Showing {visibleDevices.length} of {filteredDevices.length}
              </p>
            </div>
          )}
        </>
      )}

      {devices.length > 0 && liveSummary && (
        <p className="text-[11px] leading-relaxed text-white/35">
          Status thresholds: Good ≥ {formatThreshold(thresholds.goodMin)}% · Medium{' '}
          {formatThreshold(thresholds.mediumMin)}% to below {formatThreshold(thresholds.goodMin)}% ·
          Low {formatThreshold(thresholds.lowMin)}% to below{' '}
          {formatThreshold(thresholds.mediumMin)}% · Critical below{' '}
          {formatThreshold(thresholds.lowMin)}%. Voltage is shown separately and is never converted
          into a percentage.
        </p>
      )}
    </div>
  );
};
