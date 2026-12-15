import React, { useEffect, useMemo, useState } from 'react';
import {
  haClient,
  getActivityEvents,
  clearActivityEvents,
  type ActivityEvent,
  type ActivityType,
} from '../services/homeAssistantService';

type DateRange = 'today' | 'yesterday' | '7days' | 'all';

const typeLabels: Record<ActivityType, string> = {
  motion_detected: 'Motion detected',
  motion_cleared: 'Motion cleared',
  light_on: 'Light on',
  light_off: 'Light off',
  device_unavailable: 'Device unavailable',
  device_available: 'Device available',
  system: 'System',
};

const typeStyles: Record<ActivityType, { badge: string; border: string }> = {
  motion_detected: { badge: 'bg-red-100 text-red-700', border: '#ef4444' },
  motion_cleared: { badge: 'bg-green-100 text-green-700', border: '#22c55e' },
  light_on: { badge: 'bg-amber-100 text-amber-700', border: '#f59e0b' },
  light_off: { badge: 'bg-gray-200 text-gray-700', border: '#9ca3af' },
  device_unavailable: { badge: 'bg-orange-100 text-orange-700', border: '#f97316' },
  device_available: { badge: 'bg-indigo-100 text-indigo-700', border: '#6366f1' },
  system: { badge: 'bg-gray-100 text-gray-600', border: '#9ca3af' },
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

  return (
    <div className="min-h-screen bg-gray-50">
      <main className="pt-24 pb-8">
        <div className="max-w-7xl mx-auto px-6">
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 mb-6 border border-gray-100">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 className="text-2xl font-bold text-gray-900">Activity History</h2>
                <p className="text-gray-500">
                  {events.length} recorded event{events.length === 1 ? '' : 's'} (stored on the backend)
                </p>
              </div>
              <button
                onClick={handleClear}
                disabled={clearing || events.length === 0}
                className="px-4 py-2 rounded-lg text-sm font-medium text-red-600 bg-red-50 hover:bg-red-100 transition-colors disabled:opacity-50"
              >
                {clearing ? 'Clearing...' : 'Clear History'}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2 mt-4">
              {(
                [
                  ['today', 'Today'],
                  ['yesterday', 'Yesterday'],
                  ['7days', 'Last 7 days'],
                  ['all', 'All activities'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setRange(key)}
                  className={`px-3 py-1 rounded-full text-sm font-medium transition-colors ${
                    range === key ? 'bg-indigo-600 text-white' : 'bg-gray-200 text-gray-600 hover:bg-gray-300'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-4">
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search by device name"
                className="w-full px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
              />
              <select
                value={typeFilter}
                onChange={(event) => setTypeFilter(event.target.value as 'all' | ActivityType)}
                className="w-full px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
              >
                <option value="all">All activity types</option>
                {Object.entries(typeLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            {error && (
              <div className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                {error}
              </div>
            )}
          </div>

          {loading ? (
            <div className="space-y-2 animate-pulse">
              <div className="h-16 bg-gray-100 rounded-lg" />
              <div className="h-16 bg-gray-100 rounded-lg" />
              <div className="h-16 bg-gray-100 rounded-lg" />
              <div className="h-16 bg-gray-100 rounded-lg" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="text-center py-20 bg-white/60 rounded-2xl border border-gray-100">
              <p className="text-gray-500">
                {events.length === 0 ? 'No activity recorded yet' : 'No activities match your filters'}
              </p>
              <p className="text-sm text-gray-400 mt-2">
                {events.length === 0
                  ? 'Motion and light changes from Home Assistant will appear here'
                  : hasFilters
                    ? 'Try another date range, type or search term'
                    : 'Changes will appear here'}
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {filtered.map((event) => {
                const style = typeStyles[event.type] ?? typeStyles.system;
                return (
                  <div
                    key={event.id}
                    className="flex items-start gap-3 px-4 py-3 rounded-xl bg-white/80 border border-gray-100 border-l-4"
                    style={{ borderLeftColor: style.border }}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-medium text-gray-900">{event.description}</p>
                        <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${style.badge}`}>
                          {typeLabels[event.type] ?? event.type}
                        </span>
                      </div>
                      <p className="text-xs text-gray-500">
                        {event.entityName}
                        {event.room ? ` - ${event.room}` : ''}
                      </p>
                      <p className="text-xs text-gray-400 mt-0.5">
                        {new Date(event.timestamp).toLocaleDateString([], {
                          month: 'short',
                          day: 'numeric',
                          year: 'numeric',
                        })}{' '}
                        -{' '}
                        {new Date(event.timestamp).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </main>
    </div>
  );
};
