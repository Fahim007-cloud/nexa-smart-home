import React from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  DoorClosed,
  DoorOpen,
  History,
  Lightbulb,
  Power,
  Sparkles,
} from 'lucide-react';
import { ConnectionStatusIndicator } from '../components/ConnectionStatusIndicator';
import { LiveVoltageCard } from '../components/LiveVoltageCard';
import { MotionSensorStatus } from '../components/MotionSensorStatus';
import {
  EmptyState,
  PageIntro,
  Skeleton,
  StatCard,
  Card,
  Alert,
  buttonStyles,
  cn,
} from '../components/ui';
import { useAuth } from '../hooks/useAuth';
import { useSystemStatus } from '../hooks/useSystemStatus';
import {
  haClient,
  type LightState,
  type MotionSensorState,
  type ActivityEvent,
  type ActivityType,
  type HaSummary,
  type DashboardVoltageInfo,
  getLights,
  getMotionSensors,
  getSummary,
  getSensors,
  getActivityEventsResult,
} from '../services/homeAssistantService';
import {
  applyVoltageStateChange,
  normalizeSummaryVoltage,
  unavailableDashboardVoltage,
  voltageFromSensorInventory,
} from '../services/dashboardVoltage';

const RECENT_ACTIVITY_TYPES: ActivityType[] = [
  'motion_detected',
  'door_window_opened',
  'door_window_closed',
  'light_on',
  'light_off',
];

const isRecentActivity = (event: ActivityEvent): boolean =>
  RECENT_ACTIVITY_TYPES.includes(event.type);

const activityStyle = (
  type: ActivityType,
): { icon: typeof Activity; iconBox: string } => {
  switch (type) {
    case 'motion_detected':
      return {
        icon: Activity,
        iconBox: 'border-nexa-gold/35 bg-nexa-gold/10 text-gold-light',
      };
    case 'door_window_opened':
      return {
        icon: DoorOpen,
        iconBox: 'border-nexa-gold/35 bg-nexa-gold/10 text-gold-light',
      };
    case 'door_window_closed':
      return {
        icon: DoorClosed,
        iconBox: 'border-white/[0.08] bg-white/[0.04] text-white/50',
      };
    case 'light_on':
      return {
        icon: Lightbulb,
        iconBox: 'border-nexa-gold/35 bg-nexa-gold/10 text-gold-light',
      };
    default:
      return {
        icon: Power,
        iconBox: 'border-white/[0.08] bg-white/[0.04] text-white/50',
      };
  }
};

function formatActivityTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const SkeletonStat: React.FC = () => (
  <div className="h-full rounded-[1.55rem] border border-white/[0.08] bg-white/[0.05] p-4 shadow-premium sm:p-5">
    <Skeleton className="h-3 w-20" />
    <Skeleton className="mt-4 h-8 w-14" />
    <Skeleton className="mt-3 h-3 w-24" />
  </div>
);

type ConnectionTone = 'connected' | 'connecting' | 'disconnected' | 'unknown';

const connectionDotStyle: Record<ConnectionTone, string> = {
  connected: 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]',
  connecting: 'animate-pulse bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.55)]',
  disconnected: 'bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.55)]',
  unknown: 'bg-white/35',
};

export const Dashboard: React.FC = () => {
  const { email } = useAuth();
  const systemStatus = useSystemStatus(10000);
  const [now, setNow] = React.useState(() => new Date());
  const [lights, setLights] = React.useState<LightState[]>([]);
  const [sensors, setSensors] = React.useState<MotionSensorState[]>([]);
  const [summary, setSummary] = React.useState<HaSummary | null>(null);
  const [voltage, setVoltage] = React.useState<DashboardVoltageInfo | null>(null);
  const [activities, setActivities] = React.useState<ActivityEvent[]>([]);
  const [activityAvailable, setActivityAvailable] = React.useState(true);
  const [lastSync, setLastSync] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);

  React.useEffect(() => {
    let active = true;

    const load = async () => {
      try {
        const [
          fetchedLights,
          fetchedSensors,
          fetchedSummary,
          fetchedActivity,
        ] = await Promise.all([
          getLights(),
          getMotionSensors(),
          getSummary(),
          getActivityEventsResult(),
        ]);

        if (!active) return;

        let resolvedVoltage = normalizeSummaryVoltage(fetchedSummary?.voltage);
        if (!resolvedVoltage || (!resolvedVoltage.online && !resolvedVoltage.entityId)) {
          try {
            const sensorInventory = await getSensors();
            if (!active) return;
            resolvedVoltage = voltageFromSensorInventory(sensorInventory.sensors);
          } catch {
            if (!active) return;
            resolvedVoltage = resolvedVoltage || unavailableDashboardVoltage();
          }
        }
        if (!active) return;

        setLights(fetchedLights);
        setSensors(fetchedSensors);
        setSummary(fetchedSummary);
        setVoltage(resolvedVoltage);
        setActivities(fetchedActivity.events.slice(0, 50));
        setActivityAvailable(fetchedActivity.available);
        setLastSync(fetchedSummary?.lastSync ?? null);

        if (!fetchedSummary && fetchedLights.length === 0 && fetchedSensors.length === 0) {
          setError('No Home Assistant data. Check the backend and Home Assistant connection.');
        }
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error
              ? err.message
              : 'No Home Assistant data. Check the backend and Home Assistant connection.',
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    void load();

    const unsubscribeState = haClient.onStateChange((data) => {
      const { entity_id, new_state, entity_name, timestamp } = data;
      const entityType = entity_id.split('.')[0];

      setLastSync(timestamp);

      setVoltage((prev) =>
        applyVoltageStateChange(prev, {
          entity_id,
          new_state,
          timestamp,
          last_changed: data.last_changed,
          attributes: data.attributes,
        }),
      );

      if (entityType === 'light') {
        setLights((prev) =>
          prev.map((light) => {
            if (light.id === entity_id || light.name === entity_name) {
              return {
                ...light,
                state: new_state,
                available: new_state !== 'unavailable',
              };
            }
            return light;
          }),
        );
      }

      if (entityType === 'binary_sensor') {
        setSensors((prev) =>
          prev.map((sensor) => {
            if (sensor.id === entity_id) {
              const availability =
                new_state === 'unavailable'
                  ? 'unavailable'
                  : new_state === 'unknown'
                    ? 'unknown'
                    : 'available';
              return {
                ...sensor,
                motionDetected: new_state === 'on',
                unavailable: availability !== 'available',
                availability,
                lastDetected: new_state === 'on' ? timestamp : sensor.lastDetected,
                lastUpdate: data.last_changed ?? timestamp,
              };
            }
            return sensor;
          }),
        );
      }
    });

    const unsubscribeActivity = haClient.onActivityEvent((event) => {
      setActivities((prev) => [event, ...prev].slice(0, 50));
      setActivityAvailable(true);
    });

    return () => {
      active = false;
      unsubscribeState();
      unsubscribeActivity();
    };
  }, []);

  const hour = now.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const rawName = email ? email.split('@')[0].split(/[._-]/)[0] : '';
  const firstName = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : '';

  const lightsOn = lights.filter((light) => light.state === 'on').length;
  const lightsOff = lights.filter((light) => light.state === 'off').length;
  const activeMotion = sensors.filter((sensor) => !sensor.unavailable && sensor.motionDetected).length;

  const syncLabel = lastSync
    ? new Date(lastSync).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'No data yet';

  const homeConnection = React.useMemo((): { label: string; tone: ConnectionTone } => {
    const system = systemStatus.status;
    if (!system) {
      return systemStatus.loading
        ? { label: 'Home connecting', tone: 'connecting' }
        : { label: 'Home status unavailable', tone: 'unknown' };
    }
    const backendOk = system.backend?.status === 'connected';
    if (!backendOk) return { label: 'Backend disconnected', tone: 'disconnected' };
    const ha = system.ha;
    if (!ha?.configured) return { label: 'Home Assistant unavailable', tone: 'unknown' };
    const restOk = ha.rest === 'connected';
    const wsOk = ha.ws === 'connected';
    if (restOk && wsOk) return { label: 'Home connected', tone: 'connected' };
    if (ha.rest === 'disconnected' || ha.rest === 'error' || ha.ws === 'disconnected' || ha.ws === 'error') {
      return { label: 'Home disconnected', tone: 'disconnected' };
    }
    return { label: 'Home degraded', tone: 'connecting' };
  }, [systemStatus.status, systemStatus.loading]);

  const recentActivities = React.useMemo(
    () => activities.filter(isRecentActivity).slice(0, 5),
    [activities],
  );

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="Command centre"
        title={`${greeting}${firstName ? `, ${firstName}` : ''}.`}
        description="A calm, live view of your home, connections and recent activity."
        actions={
          <>
            <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs text-white/70">
              <span
                className={cn('h-1.5 w-1.5 rounded-full', connectionDotStyle[homeConnection.tone])}
                aria-hidden="true"
              />
              {homeConnection.label}
            </span>
            <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs text-white/60">
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  lastSync ? 'bg-nexa-gold shadow-[0_0_8px_rgba(212,175,55,0.8)]' : 'bg-white/30',
                )}
                aria-hidden="true"
              />
              Last sync {syncLabel}
            </span>
            <Link to="/assistant" className={buttonStyles('gold', 'md')}>
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              Ask NEXA
            </Link>
          </>
        }
      />

      {error && (
        <Alert tone="dark" role="alert">
          {error}
        </Alert>
      )}

      <div className="grid grid-cols-2 auto-rows-fr gap-3 sm:gap-4 xl:gap-5">
        {loading ? (
          <>
            <SkeletonStat />
            <SkeletonStat />
            <SkeletonStat />
            <SkeletonStat />
          </>
        ) : (
          <>
            <LiveVoltageCard voltage={voltage} />
            <StatCard
              label="Lights on"
              value={lightsOn}
              hint={`${lights.length} light${lights.length === 1 ? '' : 's'} in total`}
              icon={<Lightbulb className="h-4 w-4" />}
              tone="gold"
            />
            <StatCard
              label="Active motion"
              value={activeMotion}
              hint={`${sensors.length} sensor${sensors.length === 1 ? '' : 's'} monitored`}
              icon={<Activity className="h-4 w-4" />}
            />
            <StatCard
              label="Lights off"
              value={lightsOff}
              hint={`${lights.filter((l) => l.state === 'unavailable').length} unavailable`}
              icon={<Power className="h-4 w-4" />}
            />
          </>
        )}
      </div>

      <ConnectionStatusIndicator
        systemStatus={systemStatus}
        connectedDevices={summary?.devices.total ?? null}
        availableDevices={summary?.devices.available ?? null}
        lastSyncOverride={lastSync}
      />

      <Card className="flex flex-col p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
              aria-hidden="true"
            >
              <History className="h-[1.15rem] w-[1.15rem]" />
            </span>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white">Recent activity</h3>
              <p className="mt-0.5 text-[11px] text-white/55">
                Motion, door/window and light events from your home
              </p>
            </div>
          </div>
          <Link
            to="/activity"
            className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-semibold text-gold-light transition-colors hover:text-white"
          >
            View all
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>

        <div className="mt-4 flex-1">
          {loading ? (
            <div className="space-y-3">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : !activityAvailable ? (
            <EmptyState
              icon={<History className="h-5 w-5" aria-hidden="true" />}
              title="Activity history unavailable"
              description="Recent events cannot be loaded right now. Check the backend connection and try again."
              className="py-7"
            />
          ) : recentActivities.length === 0 ? (
            <EmptyState
              icon={<History className="h-5 w-5" aria-hidden="true" />}
              title="No recent activity"
              description="Motion, door/window and lighting events will appear here as they happen."
              className="py-7"
            />
          ) : (
            <ul className="divide-y divide-white/10">
              {recentActivities.map((activity) => {
                const style = activityStyle(activity.type);
                const Icon = style.icon;
                return (
                  <li key={activity.id} className="flex items-start gap-3 py-3 first:pt-1 last:pb-0">
                    <span
                      className={cn(
                        'mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border',
                        style.iconBox,
                      )}
                      aria-hidden="true"
                    >
                      <Icon className="h-4 w-4" strokeWidth={1.9} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm leading-snug text-white/85">{activity.description}</p>
                      <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-white/50">
                        <span className="font-medium text-white/70">{activity.entityName}</span>
                        {activity.room && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{activity.room}</span>
                          </>
                        )}
                      </p>
                      <p className="mt-1 text-[11px] tabular-nums text-white/42">
                        {formatActivityTimestamp(activity.timestamp)}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Card>

      <Card className="p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
              aria-hidden="true"
            >
              <Activity className="h-[1.15rem] w-[1.15rem]" />
            </span>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white">Motion sensors</h3>
              <p className="mt-0.5 text-[11px] text-white/55">
                {activeMotion > 0 ? `${activeMotion} detecting motion` : 'All clear right now'}
              </p>
            </div>
          </div>
          <Link
            to="/sensors"
            aria-label="Open sensors"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white/42 transition-colors hover:bg-nexa-gold/10 hover:text-white"
          >
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </div>

        <div className="mt-4">
          {loading ? (
            <div className="grid grid-cols-1 gap-2.5 min-[360px]:grid-cols-2 sm:gap-3 xl:grid-cols-3">
              {[0, 1, 2, 3].map((item) => (
                <Skeleton key={item} className="h-[5.5rem] w-full" />
              ))}
            </div>
          ) : sensors.length === 0 ? (
            <EmptyState
              icon={<Activity className="h-5 w-5" aria-hidden="true" />}
              title="No motion sensors found"
              description="Sensors configured in Home Assistant will appear here."
              className="py-6"
            />
          ) : (
            <div className="grid grid-cols-1 gap-2.5 min-[360px]:grid-cols-2 sm:gap-3 xl:grid-cols-3">
              {sensors.map((sensor) => (
                <MotionSensorStatus key={sensor.id} sensor={sensor} />
              ))}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
};
