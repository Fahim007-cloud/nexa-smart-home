import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Activity,
  Battery,
  Clock,
  DoorOpen,
  MapPin,
  RefreshCw,
  Search,
} from 'lucide-react';
import {
  getActivity,
  haClient,
  type ActivityDeviceStat,
  type ActivityRange,
  type ActivityResponse,
  type ActivitySensorStat,
  type ActivitySummary,
} from '../services/homeAssistantService';
import { BatteryBadge } from './BatteryIndicator';
import { formatBatteryPercentage } from '../services/batteryUtils';
import { cn } from './ui';

type ActivitySort = 'most_detected' | 'most_recent' | 'least_recent';

const RANGE_OPTIONS: { key: ActivityRange; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: '7d', label: 'Last 7 days' },
  { key: '30d', label: 'Last 30 days' },
];

const SORT_OPTIONS: { key: ActivitySort; label: string }[] = [
  { key: 'most_detected', label: 'Most detected' },
  { key: 'most_recent', label: 'Most recently detected' },
  { key: 'least_recent', label: 'Least recently detected' },
];

const SORT_LABELS: Record<ActivitySort, string> = {
  most_detected: 'Most detected',
  most_recent: 'Most recently detected',
  least_recent: 'Least recently detected',
};

function formatDateTime(value?: string | null): string {
  if (!value) return 'Not detected in this period';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatSensorState(sensor: ActivitySensorStat): string {
  if (sensor.availability === 'unavailable') return 'Unavailable';
  if (sensor.availability === 'unknown') return 'Unknown';
  if (sensor.currentState === null) return 'No state';
  const state = sensor.currentState.trim().toLowerCase();
  if (state === 'unavailable') return 'Unavailable';
  if (state === 'unknown') return 'Unknown';
  if (sensor.kind === 'motion') {
    if (state === 'on' || state === 'detected' || state === 'motion') return 'Motion detected';
    if (state === 'off' || state === 'clear') return 'Clear';
  } else {
    if (state === 'on' || state === 'open' || state === 'opening') return 'Open';
    if (state === 'off' || state === 'closed' || state === 'closing') return 'Closed';
  }
  if (state === 'on') return 'On';
  if (state === 'off') return 'Off';
  return sensor.currentState;
}

function deviceStateLabel(device: ActivityDeviceStat): string {
  if (device.sensors.length === 0) return 'No state';
  const states = [...new Set(device.sensors.map(formatSensorState))];
  return states.join(' · ');
}

function timeValue(value: string | null): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function compareByLastDetected(
  a: { lastDetectedAt: string | null; name?: string; deviceName?: string },
  b: { lastDetectedAt: string | null; name?: string; deviceName?: string },
  direction: 'recent' | 'least',
): number {
  const aTime = timeValue(a.lastDetectedAt);
  const bTime = timeValue(b.lastDetectedAt);
  const aName = (a.name || a.deviceName || '').toLowerCase();
  const bName = (b.name || b.deviceName || '').toLowerCase();
  if (aTime === null && bTime === null) return aName.localeCompare(bName);
  if (aTime === null) return 1;
  if (bTime === null) return -1;
  if (aTime !== bTime) return direction === 'recent' ? bTime - aTime : aTime - bTime;
  return aName.localeCompare(bName);
}

function compareDevices(a: ActivityDeviceStat, b: ActivityDeviceStat, sort: ActivitySort): number {
  if (sort === 'most_detected') {
    return (
      b.detectionCount - a.detectionCount ||
      compareByLastDetected(a, b, 'recent')
    );
  }
  if (sort === 'most_recent') return compareByLastDetected(a, b, 'recent');
  return compareByLastDetected(a, b, 'least');
}

function compareSensors(a: ActivitySensorStat, b: ActivitySensorStat, sort: ActivitySort): number {
  if (sort === 'most_detected') {
    return (
      b.detectionCount - a.detectionCount ||
      compareByLastDetected(a, b, 'recent')
    );
  }
  if (sort === 'most_recent') return compareByLastDetected(a, b, 'recent');
  return compareByLastDetected(a, b, 'least');
}

function BatteryInline({
  percentage,
  status,
}: {
  percentage: number | null;
  status: ActivityDeviceStat['batteryStatus'];
}) {
  if (percentage === null && !status) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-[11px] text-white/55">
      <Battery
        className={cn(
          'h-3 w-3',
          status === 'critical'
            ? 'text-red-300'
            : status === 'low'
              ? 'text-amber-300'
              : status === 'medium'
                ? 'text-amber-100/85'
                : status === 'good'
                  ? 'text-emerald-300'
                  : 'text-white/40',
        )}
        aria-hidden="true"
      />
      {percentage !== null ? (
        <>
          Battery <span className="text-white/80">{formatBatteryPercentage(percentage)}</span>
          {status && <BatteryBadge status={status} />}
        </>
      ) : status ? (
        <>
          <span>{status === 'unavailable' ? 'Battery information unavailable' : 'Battery'}</span>
          <BatteryBadge status={status} />
        </>
      ) : null}
    </span>
  );
}

function SensorStateLine({ sensor }: { sensor: ActivitySensorStat }) {
  const unavailable =
    sensor.availability === 'unavailable' || sensor.availability === 'unknown';
  return (
    <span
      className={cn(
        'inline-flex max-w-full flex-wrap items-center gap-x-1.5 rounded-lg border px-2 py-1 text-[10px]',
        unavailable
          ? 'border-white/10 bg-white/[0.03] text-white/45'
          : sensor.kind === 'door_window' && formatSensorState(sensor) === 'Open'
            ? 'border-amber-400/25 bg-amber-400/10 text-amber-200'
            : sensor.kind === 'motion' && formatSensorState(sensor) === 'Motion detected'
              ? 'border-amber-400/25 bg-amber-400/10 text-amber-200'
              : 'border-white/[0.07] bg-white/[0.03] text-white/60',
      )}
    >
      <span className="break-words text-white/50">{sensor.name}</span>
      <span className="font-medium">{formatSensorState(sensor)}</span>
    </span>
  );
}

function ActivitySensorCard({ sensor }: { sensor: ActivitySensorStat }) {
  const unavailable =
    sensor.availability === 'unavailable' || sensor.availability === 'unknown';
  return (
    <article
      className={cn(
        'flex min-w-0 flex-col rounded-2xl border bg-[#161616] p-4',
        unavailable ? 'border-white/[0.06]' : 'border-white/[0.08] hover:border-nexa-gold/35',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h5 className="break-words font-display text-sm font-semibold leading-snug text-white">
            {sensor.name}
          </h5>
          <p className="mt-1 break-words text-[11px] text-white/45">
            {sensor.deviceName || 'Standalone sensor'}
            {sensor.room?.trim() ? ` · ${sensor.room}` : ''}
          </p>
        </div>
        <span className="shrink-0 rounded-full border border-nexa-gold/30 bg-nexa-gold/10 px-2.5 py-1 text-[10px] font-semibold tabular-nums text-gold-light">
          {sensor.detectionCount} detection{sensor.detectionCount === 1 ? '' : 's'}
        </span>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 rounded-xl border border-white/[0.06] bg-[#1d1d1d] p-3 text-[11px]">
        <div className="min-w-0">
          <dt className="text-white/40">Current state</dt>
          <dd
            className={cn(
              'mt-0.5 break-words font-medium',
              unavailable ? 'text-white/45' : 'text-white/80',
            )}
          >
            {formatSensorState(sensor)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-white/40">Last detected</dt>
          <dd className="mt-0.5 break-words text-white/75">
            {formatDateTime(sensor.lastDetectedAt)}
          </dd>
        </div>
        <div className="col-span-2 min-w-0">
          <dd>
            <BatteryInline
              percentage={sensor.batteryPercentage}
              status={sensor.batteryStatus}
            />
          </dd>
        </div>
      </dl>
    </article>
  );
}

function ActivityDeviceCard({ device }: { device: ActivityDeviceStat }) {
  const unavailable =
    device.availability === 'unavailable' || device.availability === 'unknown';
  const hasBattery = device.batteryPercentage !== null || Boolean(device.batteryStatus);
  return (
    <article
      className={cn(
        'flex min-w-0 flex-col rounded-2xl border bg-[#161616] p-4 sm:p-5',
        unavailable ? 'border-white/[0.06]' : 'border-white/[0.08] hover:border-nexa-gold/35',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className={cn(
              'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border bg-[#1d1d1d]',
              unavailable
                ? 'border-white/[0.06] text-white/35'
                : 'border-nexa-gold/25 text-gold-light',
            )}
            aria-hidden="true"
          >
            <Activity className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />
          </span>
          <div className="min-w-0">
            <h4 className="break-words font-display text-sm font-semibold leading-snug text-white sm:text-[15px]">
              {device.deviceName}
            </h4>
            <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-white/50">
              {device.room?.trim() && (
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="break-words">{device.room}</span>
                </span>
              )}
              {device.room?.trim() && device.integration && (
                <span className="text-white/25" aria-hidden="true">
                  ·
                </span>
              )}
              {device.integration && <span className="break-words">{device.integration}</span>}
            </p>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="font-display text-xl font-semibold leading-none tabular-nums text-gold-light">
            {device.detectionCount}
          </p>
          <p className="mt-1 text-[10px] uppercase tracking-[0.08em] text-white/40">
            Detection{device.detectionCount === 1 ? '' : 's'}
          </p>
        </div>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-x-3 gap-y-2.5 rounded-2xl border border-white/[0.06] bg-[#1d1d1d] p-3.5 text-[11px]">
        <div className="min-w-0">
          <dt className="text-white/40">Last detected</dt>
          <dd className="mt-0.5 break-words text-white/80">
            {formatDateTime(device.lastDetectedAt)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-white/40">Current state</dt>
          <dd
            className={cn(
              'mt-0.5 break-words font-medium',
              unavailable ? 'text-white/45' : 'text-white/80',
            )}
          >
            {deviceStateLabel(device)}
          </dd>
        </div>
        {hasBattery && (
          <div className="col-span-2 min-w-0">
            <dt className="text-white/40">Battery</dt>
            <dd className="mt-1">
              <BatteryInline
                percentage={device.batteryPercentage}
                status={device.batteryStatus}
              />
            </dd>
          </div>
        )}
        <div className="col-span-2 min-w-0">
          <dt className="text-white/40">Detection sensors</dt>
          <dd className="mt-1.5 flex flex-wrap gap-1.5">
            {device.sensors.map((sensor) => (
              <SensorStateLine key={sensor.entityId} sensor={sensor} />
            ))}
          </dd>
        </div>
      </dl>
    </article>
  );
}

function SummaryCard({
  label,
  value,
  hint,
  icon,
}: {
  label: string;
  value: number;
  hint: string;
  icon: ReactNode;
}) {
  return (
    <div className="card-hover relative min-w-0 overflow-hidden rounded-[1.35rem] border border-white/[0.08] bg-[#161616] p-4 shadow-premium">
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 text-[10px] font-semibold uppercase leading-tight tracking-[0.12em] text-white/50">
          {label}
        </p>
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
          aria-hidden="true"
        >
          {icon}
        </span>
      </div>
      <p className="mt-2.5 font-display text-[1.7rem] font-semibold leading-none tracking-[-0.04em] text-white">
        {value}
      </p>
      <p className="mt-2 text-[11px] leading-snug text-white/45">{hint}</p>
    </div>
  );
}

function summaryCards(summary: ActivitySummary): {
  key: string;
  label: string;
  value: number;
  hint: string;
  icon: ReactNode;
}[] {
  return [
    {
      key: 'motion',
      label: 'Motion detections',
      value: summary.motionDetections,
      hint: `${summary.motionSensorsTracked} motion sensor${summary.motionSensorsTracked === 1 ? '' : 's'} tracked`,
      icon: <Activity className="h-4 w-4" />,
    },
    {
      key: 'door',
      label: 'Door & window openings',
      value: summary.doorWindowOpenings,
      hint: `${summary.doorWindowSensorsTracked} contact sensor${summary.doorWindowSensorsTracked === 1 ? '' : 's'} tracked`,
      icon: <DoorOpen className="h-4 w-4" />,
    },
    {
      key: 'devices',
      label: 'Active devices',
      value: summary.activeDevices,
      hint: `${summary.devicesTracked} device${summary.devicesTracked === 1 ? '' : 's'} with activity sensors`,
      icon: <Search className="h-4 w-4" />,
    },
    {
      key: 'tracked',
      label: 'Detection sensors tracked',
      value: summary.motionSensorsTracked + summary.doorWindowSensorsTracked,
      hint: 'Motion, occupancy, door and window sensors',
      icon: <Clock className="h-4 w-4" />,
    },
  ];
}

export function ActivityDetectionTab() {
  const [range, setRange] = useState<ActivityRange>('today');
  const [sort, setSort] = useState<ActivitySort>('most_detected');
  const [data, setData] = useState<ActivityResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    getActivity(range)
      .then((response) => {
        if (!active) return;
        setData(response);
        setError(null);
      })
      .catch((err: any) => {
        if (!active) return;
        setData(null);
        setError(err?.message || 'Activity history unavailable');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [range, reloadKey]);

  useEffect(() => {
    const unsubscribe = haClient.onInventoryUpdate(() => {
      setLoading(true);
      setError(null);
      setData(null);
      setReloadKey((key) => key + 1);
    });
    return () => {
      unsubscribe();
    };
  }, []);

  const selectRange = (nextRange: ActivityRange) => {
    if (nextRange === range) return;
    setRange(nextRange);
    setLoading(true);
    setError(null);
    setData(null);
  };

  const reload = () => {
    setLoading(true);
    setError(null);
    setData(null);
    setReloadKey((key) => key + 1);
  };

  const available = Boolean(data?.available && data.summary);
  const devices = useMemo(
    () => (data?.devices ? [...data.devices].sort((a, b) => compareDevices(a, b, sort)) : []),
    [data, sort],
  );
  const motionSensors = useMemo(
    () =>
      data?.motionSensors
        ? [...data.motionSensors].sort((a, b) => compareSensors(a, b, sort))
        : [],
    [data, sort],
  );
  const doorSensors = useMemo(
    () =>
      data?.doorWindowSensors
        ? [...data.doorWindowSensors].sort((a, b) => compareSensors(a, b, sort))
        : [],
    [data, sort],
  );
  const recentDevices = useMemo(
    () =>
      (data?.devices || [])
        .filter((device) => device.lastDetectedAt !== null)
        .sort((a, b) => compareByLastDetected(a, b, 'recent'))
        .slice(0, 5),
    [data],
  );

  const controls = (
    <div className="flex min-w-0 flex-col gap-3 rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-3.5 sm:p-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label="Activity time range">
          {RANGE_OPTIONS.map((option) => {
            const selected = range === option.key;
            return (
              <button
                key={option.key}
                type="button"
                onClick={() => selectRange(option.key)}
                aria-pressed={selected}
                className={cn(
                  'inline-flex min-h-10 items-center justify-center rounded-full border px-3.5 text-xs font-semibold transition-all duration-200',
                  selected
                    ? 'border-nexa-gold/60 bg-nexa-gold/15 text-gold-light'
                    : 'border-white/10 bg-white/[0.03] text-white/60 hover:border-white/20 hover:text-white',
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
          <label className="min-w-0">
            <span className="sr-only">Sort activity</span>
            <select
              value={sort}
              onChange={(event) => setSort(event.target.value as ActivitySort)}
              className="input-dark !min-h-10 w-full !rounded-xl text-xs sm:w-56"
            >
              {SORT_OPTIONS.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={reload}
            disabled={loading}
            className="inline-flex min-h-10 items-center justify-center gap-2 rounded-full border border-white/10 bg-white/[0.03] px-4 text-xs font-semibold text-white/65 transition-colors hover:border-nexa-gold/40 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>
      <p className="text-[11px] leading-relaxed text-white/40">
        Real Home Assistant Recorder history. State changes are counted once: Clear → Detected for
        motion, and Closed → Open for doors and windows. Repeated updates for an unchanged state
        are ignored.
      </p>
    </div>
  );

  if (loading) {
    return (
      <div className="min-w-0 space-y-4" aria-label="Most Used & Detected activity">
        {controls}
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {[0, 1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-[8.5rem] animate-pulse rounded-[1.35rem] border border-white/[0.05] bg-[#1a1a1a]"
            />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {[0, 1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-[15rem] animate-pulse rounded-2xl border border-white/[0.05] bg-[#1a1a1a]"
            />
          ))}
        </div>
      </div>
    );
  }

  if (error || !available || !data) {
    return (
      <div className="min-w-0 space-y-4" aria-label="Most Used & Detected activity">
        {controls}
        <div className="rounded-[1.55rem] border border-dashed border-white/10 bg-[#101010] px-5 py-12 text-center">
          <Clock className="mx-auto h-5 w-5 text-white/35" aria-hidden="true" />
          <p className="mt-3 font-display text-base font-semibold text-white">
            Activity history unavailable
          </p>
          <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-white/45">
            {data?.message ||
              error ||
              'Home Assistant did not return usable activity history for this period.'}
          </p>
          <p className="mx-auto mt-2 text-[11px] text-white/35">
            Detection counts are not shown when historical data is unavailable.
          </p>
          <button
            type="button"
            onClick={reload}
            className="mt-4 inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.05] px-5 text-sm font-semibold text-white transition-colors hover:border-nexa-gold hover:bg-nexa-gold/10"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-4" aria-label="Most Used & Detected activity">
      {controls}

      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-white/40">
        <span>
          Source: Home Assistant Recorder history · {RANGE_OPTIONS.find((item) => item.key === range)?.label}
        </span>
        <span>
          {formatDateTime(data.rangeStart)} – {formatDateTime(data.rangeEnd)}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {summaryCards(data.summary!).map((card) => (
          <SummaryCard
            key={card.key}
            label={card.label}
            value={card.value}
            hint={card.hint}
            icon={card.icon}
          />
        ))}
      </div>

      <section aria-label="Most active devices" className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2 px-1">
          <div>
            <h3 className="font-display text-base font-semibold text-white sm:text-lg">
              Most active devices
            </h3>
            <p className="mt-0.5 text-xs text-white/45">
              {devices.length} physical device{devices.length === 1 ? '' : 's'} with detection
              sensors · {SORT_LABELS[sort]}
            </p>
          </div>
        </div>
        {devices.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-white/10 bg-[#101010] px-5 py-8 text-center text-xs text-white/45">
            No motion, door or window devices were found in Home Assistant.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {devices.map((device) => (
              <ActivityDeviceCard key={device.deviceId} device={device} />
            ))}
          </div>
        )}
      </section>

      <section
        aria-label="Recently detected devices"
        className="rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-4 sm:p-5"
      >
        <h3 className="font-display text-base font-semibold text-white sm:text-lg">
          Recently detected devices
        </h3>
        <p className="mt-0.5 text-xs text-white/45">
          Latest real detections in the selected period.
        </p>
        {recentDevices.length === 0 ? (
          <p className="mt-4 rounded-2xl border border-white/[0.06] bg-[#101010] px-4 py-4 text-xs text-white/45">
            No devices were detected in this period.
          </p>
        ) : (
          <ul className="mt-4 space-y-2">
            {recentDevices.map((device) => (
              <li
                key={device.deviceId}
                className="flex flex-col gap-2 rounded-2xl border border-white/[0.06] bg-[#101010] px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="break-words text-sm font-medium text-white">
                    {device.deviceName}
                  </p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-white/45">
                    {device.room?.trim() && (
                      <span className="inline-flex items-center gap-1">
                        <MapPin className="h-3 w-3" aria-hidden="true" />
                        {device.room}
                      </span>
                    )}
                    <span>{deviceStateLabel(device)}</span>
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 sm:justify-end">
                  <BatteryInline
                    percentage={device.batteryPercentage}
                    status={device.batteryStatus}
                  />
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-white/60">
                    <Clock className="h-3 w-3 text-white/40" aria-hidden="true" />
                    {formatDateTime(device.lastDetectedAt)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Most frequently detected motion sensors" className="min-w-0 space-y-3">
        <div className="px-1">
          <h3 className="font-display text-base font-semibold text-white sm:text-lg">
            Most frequently detected motion sensors
          </h3>
          <p className="mt-0.5 text-xs text-white/45">
            {motionSensors.length} motion or occupancy sensor{motionSensors.length === 1 ? '' : 's'} ·{' '}
            {SORT_LABELS[sort]}
          </p>
        </div>
        {motionSensors.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-white/10 bg-[#101010] px-5 py-8 text-center text-xs text-white/45">
            No motion or occupancy sensors were found in Home Assistant.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {motionSensors.map((sensor) => (
              <ActivitySensorCard key={sensor.entityId} sensor={sensor} />
            ))}
          </div>
        )}
      </section>

      <section aria-label="Most frequently opened doors and windows" className="min-w-0 space-y-3">
        <div className="px-1">
          <h3 className="font-display text-base font-semibold text-white sm:text-lg">
            Most frequently opened doors &amp; windows
          </h3>
          <p className="mt-0.5 text-xs text-white/45">
            {doorSensors.length} door or window sensor{doorSensors.length === 1 ? '' : 's'} ·{' '}
            {SORT_LABELS[sort]}
          </p>
        </div>
        {doorSensors.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-white/10 bg-[#101010] px-5 py-8 text-center text-xs text-white/45">
            No door or window sensors were found in Home Assistant.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {doorSensors.map((sensor) => (
              <ActivitySensorCard key={sensor.entityId} sensor={sensor} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
