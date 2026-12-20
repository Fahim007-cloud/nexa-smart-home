import React from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  Cpu,
  Gauge,
  History,
  Lightbulb,
  Power,
  Sparkles,
  Zap,
} from 'lucide-react';
import { ConnectionStatusIndicator } from '../components/ConnectionStatusIndicator';
import { MotionSensorStatus } from '../components/MotionSensorStatus';
import { RoomDevices } from '../components/RoomDevices';
import {
  EmptyState,
  PageIntro,
  Skeleton,
  StatCard,
  Card,
  Alert,
  Badge,
  buttonStyles,
  cn,
} from '../components/ui';
import { useAuth } from '../hooks/useAuth';
import {
  haClient,
  type LightState,
  type MotionSensorState,
  type ActivityEvent,
  type HaSummary,
  type EnergySummary,
  getLights,
  getMotionSensors,
  getSummary,
  getActivityEvents,
  toggleLight,
} from '../services/homeAssistantService';

function formatTime(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const SkeletonStat: React.FC = () => (
  <div className="rounded-[1.55rem] border border-white/[0.08] bg-white/[0.05] p-5 shadow-premium">
    <Skeleton className="h-3 w-20" />
    <Skeleton className="mt-4 h-8 w-14" />
    <Skeleton className="mt-3 h-3 w-24" />
  </div>
);

export const Dashboard: React.FC = () => {
  const { email } = useAuth();
  const [lights, setLights] = React.useState<LightState[]>([]);
  const [sensors, setSensors] = React.useState<MotionSensorState[]>([]);
  const [summary, setSummary] = React.useState<HaSummary | null>(null);
  const [activities, setActivities] = React.useState<ActivityEvent[]>([]);
  const [energy, setEnergy] = React.useState<EnergySummary | null>(null);
  const [automationSummary, setAutomationSummary] = React.useState<{
    total: number;
    enabled: number;
    overrides: number;
  } | null>(null);
  const [lastSync, setLastSync] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;

    const load = async () => {
      try {
        const [fetchedLights, fetchedSensors, fetchedSummary, fetchedActivities, fetchedEnergy, fetchedAutomations] =
          await Promise.all([
            getLights(),
            getMotionSensors(),
            getSummary(),
            getActivityEvents(),
            haClient.getAiEnergy(),
            haClient.getAutomationData().catch(() => null),
          ]);

        if (!active) return;

        setLights(fetchedLights);
        setSensors(fetchedSensors);
        setSummary(fetchedSummary);
        setActivities(fetchedActivities.slice(0, 5));
        setEnergy(fetchedEnergy);
        setAutomationSummary(
          fetchedAutomations
            ? {
                total: fetchedAutomations.rules.length,
                enabled: fetchedAutomations.rules.filter((rule) => rule.enabled).length,
                overrides: fetchedAutomations.overrides.length,
              }
            : null,
        );
        setLastSync(fetchedSummary?.lastSync ?? null);

        if (!fetchedSummary && fetchedLights.length === 0 && fetchedSensors.length === 0) {
          setError('No Home Assistant data. Check the backend and Home Assistant connection.');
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

      if (entityType === 'light') {
        setLights((prev) =>
          prev.map((light) => {
            if (light.id === entity_id || light.name === entity_name) {
              return { ...light, state: new_state, available: new_state !== 'unavailable' };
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
      setActivities((prev) => [event, ...prev].slice(0, 5));
    });

    return () => {
      active = false;
      unsubscribeState();
      unsubscribeActivity();
    };
  }, []);

  const handleLightToggle = async (lightId: string) => {
    try {
      const result = await toggleLight(lightId);
      setLights((prev) =>
        prev.map((light) => (light.id === lightId ? { ...light, state: result.light.state } : light)),
      );
    } catch (err) {
      console.error('Failed to toggle light:', err);
    }
  };

  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const rawName = email ? email.split('@')[0].split(/[._-]/)[0] : '';
  const firstName = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : '';

  const lightsOn = lights.filter((light) => light.state === 'on').length;
  const lightsOff = lights.filter((light) => light.state === 'off').length;
  const activeMotion = sensors.filter((sensor) => sensor.motionDetected).length;
  const totalDevices =
    summary?.devices.total ?? new Set([...lights.map((l) => l.id), ...sensors.map((s) => s.id)]).size;

  const syncLabel = lastSync
    ? new Date(lastSync).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'No data yet';

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="Command centre"
        title={`${greeting}${firstName ? `, ${firstName}` : ''}.`}
        description="Your home is connected and quietly working in the background. Here is the live picture."
        actions={
          <>
            <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs text-white/60">
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  lastSync ? 'bg-nexa-gold shadow-[0_0_8px_rgba(212,175,55,0.8)]' : 'bg-white/30',
                )}
                aria-hidden="true"
              />
              Synced {syncLabel}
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

      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        {loading ? (
          <>
            <SkeletonStat />
            <SkeletonStat />
            <SkeletonStat />
            <SkeletonStat />
          </>
        ) : (
          <>
            <StatCard
              label="Connected devices"
              value={totalDevices}
              hint={summary ? `${summary.devices.available} available right now` : 'Across your home'}
              icon={<Cpu className="h-4 w-4" />}
            />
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

      <div className="grid gap-4 lg:gap-5 xl:grid-cols-12">
        <div className="xl:col-span-4">
          <ConnectionStatusIndicator />
        </div>

        <Card className="flex flex-col p-5 xl:col-span-5">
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
                <p className="mt-0.5 text-[11px] text-white/55">The latest events from your home</p>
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
            ) : activities.length === 0 ? (
              <EmptyState
                icon={<History className="h-5 w-5" aria-hidden="true" />}
                title="No activity recorded yet"
                description="Motion and light changes will appear here as they happen."
                className="py-7"
              />
            ) : (
              <ul className="divide-y divide-white/10">
                {activities.map((activity) => {
                  const activeEvent = [
                    'light_on',
                    'motion_detected',
                    'device_available',
                    'battery_low',
                    'battery_critical',
                    'battery_recovered',
                    'system',
                  ].includes(activity.type);
                  return (
                    <li key={activity.id} className="flex items-start gap-3 py-3 first:pt-1 last:pb-0">
                      <span
                        className={cn(
                          'mt-1.5 h-2 w-2 shrink-0 rounded-full',
                          activeEvent ? 'bg-nexa-gold' : 'bg-white/20',
                        )}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm leading-snug text-white/85">{activity.description}</p>
                        <p className="mt-1 text-[11px] text-white/42">
                          {formatTime(activity.timestamp)}
                          {activity.room ? ` · ${activity.room}` : ''}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </Card>

        <div className="grid gap-4 sm:grid-cols-2 xl:col-span-3 xl:grid-cols-1">
          <Card className="p-5">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
                  aria-hidden="true"
                >
                  <Gauge className="h-4 w-4" />
                </span>
                <h3 className="font-display text-sm font-semibold text-white">Energy snapshot</h3>
              </div>
              <Link
                to="/assistant?tab=energy"
                aria-label="Open energy insights"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white/42 transition-colors hover:bg-nexa-gold/10 hover:text-white"
              >
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </div>
            {loading ? (
              <div className="mt-4 space-y-2">
                <Skeleton className="h-7 w-24" />
                <Skeleton className="h-3 w-36" />
              </div>
            ) : energy?.available ? (
              <div className="mt-4">
                <p className="font-display text-2xl font-semibold leading-none tracking-[-0.04em] text-white">
                  {energy.currentPowerW !== null ? `${energy.currentPowerW} W` : '—'}
                </p>
                <p className="mt-1.5 text-[11px] text-white/55">Current power draw</p>
                <div className="mt-4 grid grid-cols-2 gap-3 border-t border-white/10 pt-3">
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-[0.1em] text-white/42">Today</p>
                    <p className="mt-1 text-sm font-semibold tabular-nums text-white">
                      {energy.todayKwh !== null ? `${energy.todayKwh} kWh` : '—'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-[0.1em] text-white/42">Month</p>
                    <p className="mt-1 text-sm font-semibold tabular-nums text-white">
                      {energy.monthKwh !== null ? `${energy.monthKwh} kWh` : '—'}
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <p className="mt-4 text-xs leading-relaxed text-white/55">
                {energy?.message || 'Energy monitoring is unavailable right now.'}
              </p>
            )}
          </Card>

          <Card className="p-5">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
                  aria-hidden="true"
                >
                  <Zap className="h-4 w-4" />
                </span>
                <h3 className="font-display text-sm font-semibold text-white">Automations</h3>
              </div>
              <Link
                to="/automations"
                aria-label="Open automations"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white/42 transition-colors hover:bg-nexa-gold/10 hover:text-white"
              >
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </div>
            {loading ? (
              <div className="mt-4 space-y-2">
                <Skeleton className="h-7 w-24" />
                <Skeleton className="h-3 w-36" />
              </div>
            ) : automationSummary ? (
              <div className="mt-4">
                <p className="font-display text-2xl font-semibold leading-none tracking-[-0.04em] text-white">
                  {automationSummary.enabled}
                  <span className="text-base font-medium text-white/42"> / {automationSummary.total}</span>
                </p>
                <p className="mt-1.5 text-[11px] text-white/55">Automations enabled</p>
                <div className="mt-4 border-t border-white/10 pt-3">
                  <Badge tone={automationSummary.overrides > 0 ? 'gold' : 'neutral'}>
                    {automationSummary.overrides > 0
                      ? `${automationSummary.overrides} manual override${automationSummary.overrides === 1 ? '' : 's'}`
                      : 'No manual overrides'}
                  </Badge>
                </div>
              </div>
            ) : (
              <p className="mt-4 text-xs leading-relaxed text-white/55">
                Could not load the automation summary. Open Automations to check the connection.
              </p>
            )}
          </Card>
        </div>
      </div>

      <div className="grid gap-4 lg:gap-5 xl:grid-cols-12">
        <Card className="p-5 xl:col-span-4">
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
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-1">
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-full" />
              </div>
            ) : sensors.length === 0 ? (
              <EmptyState
                icon={<Activity className="h-5 w-5" aria-hidden="true" />}
                title="No motion sensors found"
                description="Sensors configured in Home Assistant will appear here."
                className="py-6"
              />
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-1">
                {sensors.map((sensor) => (
                  <MotionSensorStatus key={sensor.id} sensor={sensor} />
                ))}
              </div>
            )}
          </div>
        </Card>

        <Card className="min-w-0 p-5 xl:col-span-8">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <span
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
                aria-hidden="true"
              >
                <Lightbulb className="h-[1.15rem] w-[1.15rem]" />
              </span>
              <div className="min-w-0">
                <h3 className="font-display text-base font-semibold text-white">Quick light controls</h3>
                <p className="mt-0.5 text-[11px] text-white/55">
                  {lightsOn} of {lights.length} lights are on
                </p>
              </div>
            </div>
            <Link to="/devices" className={buttonStyles('outline', 'sm', 'shrink-0')}>
              All lights
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>

          <div className="mt-4">
            {loading ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Skeleton className="h-[10.5rem] w-full rounded-[1.65rem]" />
                <Skeleton className="h-[10.5rem] w-full rounded-[1.65rem]" />
                <Skeleton className="h-[10.5rem] w-full rounded-[1.65rem]" />
                <Skeleton className="h-[10.5rem] w-full rounded-[1.65rem]" />
              </div>
            ) : (
              <RoomDevices lights={lights} onLightToggle={handleLightToggle} />
            )}
          </div>
        </Card>
      </div>
    </div>
  );
};
