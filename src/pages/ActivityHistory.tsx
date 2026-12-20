import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Battery,
  DoorClosed,
  DoorOpen,
  History,
  Lightbulb,
  Power,
  Search,
  Settings,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  haClient,
  getActivityEvents,
  clearActivityEvents,
  type ActivityEvent,
  type ActivityType,
} from '../services/homeAssistantService';
import { Alert, Badge, Button, Card, EmptyState, PageIntro, Skeleton, cn } from '../components/ui';

type DateRange = 'today' | 'yesterday' | '7days' | 'all';

const typeLabels: Record<ActivityType, string> = {
  motion_detected: 'Motion detected',
  motion_cleared: 'Motion cleared',
  door_window_opened: 'Door/window opened',
  door_window_closed: 'Door/window closed',
  light_on: 'Light on',
  light_off: 'Light off',
  device_unavailable: 'Device unavailable',
  device_available: 'Device available',
  battery_low: 'Battery low',
  battery_critical: 'Battery critical',
  battery_recovered: 'Battery recovered',
  system: 'System',
};

const typeStyles: Record<
  ActivityType,
  { tone: 'gold' | 'neutral'; icon: typeof Activity; iconBox: string }
> = {
  motion_detected: {
    tone: 'gold',
    icon: Activity,
    iconBox: 'border-nexa-gold/40 bg-nexa-gold/10 text-gold-light',
  },
  motion_cleared: {
    tone: 'neutral',
    icon: Activity,
    iconBox: 'border-white/[0.07] bg-white/[0.05] text-white/42',
  },
  door_window_opened: {
    tone: 'gold',
    icon: DoorOpen,
    iconBox: 'border-nexa-gold/40 bg-nexa-gold/10 text-gold-light',
  },
  door_window_closed: {
    tone: 'neutral',
    icon: DoorClosed,
    iconBox: 'border-white/[0.07] bg-white/[0.05] text-white/42',
  },
  light_on: {
    tone: 'gold',
    icon: Lightbulb,
    iconBox: 'border-nexa-gold/40 bg-nexa-gold/10 text-gold-light',
  },
  light_off: {
    tone: 'neutral',
    icon: Power,
    iconBox: 'border-white/[0.07] bg-white/[0.05] text-white/42',
  },
  device_unavailable: {
    tone: 'gold',
    icon: WifiOff,
    iconBox: 'border-nexa-gold/40 bg-nexa-gold/10 text-gold-light',
  },
  device_available: {
    tone: 'neutral',
    icon: Wifi,
    iconBox: 'border-white/[0.07] bg-white/[0.05] text-white/42',
  },
  battery_low: {
    tone: 'gold',
    icon: Battery,
    iconBox: 'border-amber-400/40 bg-amber-400/10 text-amber-300',
  },
  battery_critical: {
    tone: 'gold',
    icon: AlertTriangle,
    iconBox: 'border-red-400/40 bg-red-400/10 text-red-300',
  },
  battery_recovered: {
    tone: 'neutral',
    icon: Battery,
    iconBox: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  },
  system: {
    tone: 'neutral',
    icon: Settings,
    iconBox: 'border-white/[0.07] bg-white/[0.05] text-white/42',
  },
};

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function matchesRange(timestamp: string, range: DateRange): boolean {
  if (range === 'all') return true;
  const time = new Date(timestamp).getTime();
  if (Number.isNaN(time)) return false;

  const today = startOfDay(new Date());
  const day = 24 * 60 * 60 * 1000;

  if (range === 'today') return time >= today;
  if (range === 'yesterday') return time >= today - day && time < today;
  return time >= today - 6 * day;
}

function formatEventDate(timestamp: string): string {
  return new Date(timestamp).toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function formatEventTime(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export const ActivityHistory: React.FC = () => {
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [range, setRange] = useState<DateRange>('all');
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | ActivityType>('all');
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    let active = true;

    const loadEvents = async () => {
      try {
        const fetched = await getActivityEvents();
        if (active) setEvents(fetched);
      } catch (err: any) {
        if (active) setError(err.message || 'Failed to load activity history');
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadEvents();

    const unsubscribe = haClient.onActivityEvent((event) => {
      setEvents((prev) => [event, ...prev].slice(0, 2000));
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return events.filter((event) => {
      if (!matchesRange(event.timestamp, range)) return false;
      if (typeFilter !== 'all' && event.type !== typeFilter) return false;
      if (term && !event.entityName.toLowerCase().includes(term)) return false;
      return true;
    });
  }, [events, range, search, typeFilter]);

  const handleClear = async () => {
    if (!window.confirm('Clear all activity history? This cannot be undone.')) return;

    setClearing(true);
    try {
      const ok = await clearActivityEvents();
      if (ok) {
        setEvents([]);
      } else {
        setError('Could not clear activity history');
      }
    } catch {
      setError('Could not clear activity history');
    } finally {
      setClearing(false);
    }
  };

  const hasFilters = range !== 'all' || typeFilter !== 'all' || search.trim() !== '';

  const rangeOptions: { key: DateRange; label: string }[] = [
    { key: 'today', label: 'Today' },
    { key: 'yesterday', label: 'Yesterday' },
    { key: '7days', label: 'Last 7 days' },
    { key: 'all', label: 'All activities' },
  ];

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="Audit trail"
        title="Activity History"
        description={`${events.length} recorded event${events.length === 1 ? '' : 's'}, stored securely on the backend and updated live.`}
        actions={
          <Button
            variant="outline"
            onClick={() => void handleClear()}
            disabled={clearing || events.length === 0}
            loading={clearing}
          >
            {!clearing && <Trash2 className="h-4 w-4" aria-hidden="true" />}
            {clearing ? 'Clearing…' : 'Clear history'}
          </Button>
        }
      />

      <Card className="p-4 sm:p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div
            className="flex w-full flex-wrap items-center gap-1 rounded-2xl border border-white/[0.08] bg-white/[0.05] p-1 sm:rounded-full lg:w-auto"
            role="group"
            aria-label="Filter by date range"
          >
            {rangeOptions.map((option) => (
              <button
                key={option.key}
                type="button"
                onClick={() => setRange(option.key)}
                aria-pressed={range === option.key}
                className={cn(
                  'inline-flex min-h-10 flex-1 items-center justify-center whitespace-nowrap rounded-full px-3.5 text-xs font-semibold transition-all duration-200 sm:flex-none',
                  range === option.key
                    ? 'bg-nexa-gold text-nexa-black shadow-sm'
                    : 'text-white/55 hover:text-white',
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
          <p className="text-xs text-white/55" aria-live="polite">
            Showing <span className="font-semibold text-white">{filtered.length}</span> of{' '}
            <span className="font-semibold text-white">{events.length}</span> events
          </p>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_14rem]">
          <div className="relative min-w-0">
            <label htmlFor="activity-search" className="sr-only">
              Search activity by device name
            </label>
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-white/42"
              aria-hidden="true"
            />
            <input
              id="activity-search"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search by device name"
              className="input pl-10"
            />
          </div>
          <div className="min-w-0">
            <label htmlFor="activity-type" className="sr-only">
              Filter by activity type
            </label>
            <select
              id="activity-type"
              value={typeFilter}
              onChange={(event) => setTypeFilter(event.target.value as 'all' | ActivityType)}
              className="input"
            >
              <option value="all">All activity types</option>
              {Object.entries(typeLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {error && (
          <Alert role="alert" className="mt-4">
            {error}
          </Alert>
        )}
      </Card>

      {loading ? (
        <div className="space-y-2.5">
          {[0, 1, 2, 3].map((item) => (
            <div
              key={item}
              className="flex items-center gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.05] p-4 shadow-premium"
            >
              <Skeleton className="h-10 w-10 shrink-0 rounded-xl" />
              <div className="min-w-0 flex-1 space-y-2">
                <Skeleton className="h-3.5 w-2/3" />
                <Skeleton className="h-3 w-2/5" />
              </div>
            </div>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <Card className="p-5">
          <EmptyState
            icon={<History className="h-5 w-5" aria-hidden="true" />}
            title={events.length === 0 ? 'No activity recorded yet' : 'No activities match your filters'}
            description={
              events.length === 0
                ? 'Motion, door/window and light changes from Home Assistant will appear here.'
                : hasFilters
                  ? 'Try another date range, type or search term.'
                  : 'Changes will appear here.'
            }
            action={
              hasFilters && events.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setRange('all');
                    setTypeFilter('all');
                    setSearch('');
                  }}
                  className="inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.05] px-5 text-sm font-semibold text-white transition-colors hover:border-nexa-gold hover:bg-nexa-gold/10"
                >
                  Clear filters
                </button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <ol className="space-y-2.5" aria-label="Activity timeline">
          {filtered.map((event) => {
            const style = typeStyles[event.type] ?? typeStyles.system;
            const Icon = style.icon;
            return (
              <li
                key={event.id}
                className="card-hover flex flex-col gap-2 rounded-2xl border border-white/[0.08] bg-white/[0.05] p-4 text-white shadow-premium sm:flex-row sm:items-center sm:justify-between sm:gap-4"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <span
                    className={cn(
                      'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border',
                      style.iconBox,
                    )}
                    aria-hidden="true"
                  >
                    <Icon className="h-[1.05rem] w-[1.05rem]" strokeWidth={1.8} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="min-w-0 break-words text-sm font-medium leading-snug text-white">
                        {event.description}
                      </p>
                      <Badge tone={style.tone}>{typeLabels[event.type] ?? event.type}</Badge>
                    </div>
                    <p className="mt-1 break-words text-xs text-white/55">
                      {event.entityName}
                      {event.room ? ` · ${event.room}` : ''}
                    </p>
                    <p className="mt-1.5 text-[11px] text-white/42 sm:hidden">
                      {formatEventDate(event.timestamp)} · {formatEventTime(event.timestamp)}
                    </p>
                  </div>
                </div>
                <div className="hidden shrink-0 text-right sm:block">
                  <p className="text-xs font-medium tabular-nums text-white/75">
                    {formatEventTime(event.timestamp)}
                  </p>
                  <p className="mt-0.5 text-[11px] text-white/42">{formatEventDate(event.timestamp)}</p>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
};
