import React from 'react';
import { ConnectionStatusIndicator } from '../components/ConnectionStatusIndicator';
import { MotionSensorStatus } from '../components/MotionSensorStatus';
import { RoomDevices } from '../components/RoomDevices';
import {
  haClient,
  type LightState,
  type MotionSensorState,
  type ActivityEvent,
  type HaSummary,
  getLights,
  getMotionSensors,
  getSummary,
  getActivityEvents,
  toggleLight,
} from '../services/homeAssistantService';

function formatTime(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const StatCard: React.FC<{ label: string; value: string | number; accent: string }> = ({ label, value, accent }) => (
  <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-5 border border-gray-100">
    <p className={`text-3xl font-bold ${accent}`}>{value}</p>
    <p className="text-sm text-gray-500 mt-1">{label}</p>
  </div>
);

const SkeletonCard: React.FC = () => (
  <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-5 border border-gray-100 animate-pulse">
    <div className="h-8 w-14 bg-gray-200 rounded mb-2" />
    <div className="h-4 w-24 bg-gray-100 rounded" />
  </div>
);

export const Dashboard: React.FC = () => {
  const [lights, setLights] = React.useState<LightState[]>([]);
  const [sensors, setSensors] = React.useState<MotionSensorState[]>([]);
  const [summary, setSummary] = React.useState<HaSummary | null>(null);
  const [activities, setActivities] = React.useState<ActivityEvent[]>([]);
  const [lastSync, setLastSync] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;

    const load = async () => {
      try {
        const [fetchedLights, fetchedSensors, fetchedSummary, fetchedActivities] = await Promise.all([
          getLights(),
          getMotionSensors(),
          getSummary(),
          getActivityEvents(),
        ]);

        if (!active) return;

        setLights(fetchedLights);
        setSensors(fetchedSensors);
        setSummary(fetchedSummary);
        setActivities(fetchedActivities.slice(0, 5));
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

      if (entityType === 'binary_sensor' && entity_id.includes('motion')) {
        setSensors((prev) =>
          prev.map((sensor) => {
            if (sensor.id === entity_id || sensor.name === entity_name) {
              return {
                ...sensor,
                motionDetected: new_state === 'on',
                unavailable: new_state === 'unavailable',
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

  const lightsOn = lights.filter((light) => light.state === 'on').length;
  const lightsOff = lights.filter((light) => light.state === 'off').length;
  const activeMotion = sensors.filter((sensor) => sensor.motionDetected).length;
  const totalDevices =
    summary?.devices.total ?? new Set([...lights.map((l) => l.id), ...sensors.map((s) => s.id)]).size;

  const syncLabel = lastSync
    ? new Date(lastSync).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'No data yet';

  return (
    <main className="pt-20 pb-8">
      <div className="max-w-7xl mx-auto px-6">
        <div className="flex items-end justify-between mb-6">
          <div>
            <h2 className="text-2xl font-bold text-gray-900">Overview</h2>
            <p className="text-sm text-gray-500">Last synchronized: {syncLabel}</p>
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
          {loading ? (
            <>
              <SkeletonCard />
              <SkeletonCard />
              <SkeletonCard />
              <SkeletonCard />
            </>
          ) : (
            <>
              <StatCard label="Connected Devices" value={totalDevices} accent="text-gray-900" />
              <StatCard label="Active Motion Sensors" value={activeMotion} accent="text-red-600" />
              <StatCard label="Lights On" value={lightsOn} accent="text-amber-500" />
              <StatCard label="Lights Off" value={lightsOff} accent="text-gray-600" />
            </>
          )}
        </div>

        {error && (
          <div className="mb-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
          <div className="space-y-6">
            <ConnectionStatusIndicator />

            <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-5 border border-gray-100">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-gray-900">Recent Activity</h3>
                <a href="/activity" className="text-xs font-medium text-indigo-600 hover:text-indigo-500">
                  View all
                </a>
              </div>

              {loading ? (
                <div className="space-y-2 animate-pulse">
                  <div className="h-10 bg-gray-100 rounded-lg" />
                  <div className="h-10 bg-gray-100 rounded-lg" />
                  <div className="h-10 bg-gray-100 rounded-lg" />
                </div>
              ) : activities.length === 0 ? (
                <p className="text-sm text-gray-500">No activity recorded yet.</p>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {activities.map((activity) => (
                    <li key={activity.id} className="py-2">
                      <p className="text-sm text-gray-800">{activity.description}</p>
                      <p className="text-xs text-gray-400">
                        {formatTime(activity.timestamp)}
                        {activity.room ? ` - ${activity.room}` : ''}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div>
            <h2 className="text-2xl font-bold text-gray-900 mb-3">Motion Sensors</h2>
            {loading ? (
              <div className="grid grid-cols-2 gap-3 animate-pulse">
                <div className="h-10 bg-gray-100 rounded-lg" />
                <div className="h-10 bg-gray-100 rounded-lg" />
                <div className="h-10 bg-gray-100 rounded-lg" />
                <div className="h-10 bg-gray-100 rounded-lg" />
              </div>
            ) : sensors.length === 0 ? (
              <p className="text-sm text-gray-500">No motion sensors found in Home Assistant.</p>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                {sensors.map((sensor) => (
                  <MotionSensorStatus key={sensor.id} sensor={sensor} />
                ))}
              </div>
            )}
          </div>
        </div>

        <div>
          <h2 className="text-2xl font-bold text-gray-900 mb-3">Light Controls</h2>
          {loading ? (
            <div className="grid grid-cols-2 gap-3 animate-pulse">
              <div className="h-24 bg-gray-100 rounded-2xl" />
              <div className="h-24 bg-gray-100 rounded-2xl" />
              <div className="h-24 bg-gray-100 rounded-2xl" />
              <div className="h-24 bg-gray-100 rounded-2xl" />
            </div>
          ) : (
            <RoomDevices lights={lights} onLightToggle={handleLightToggle} />
          )}
        </div>
      </div>
    </main>
  );
};
