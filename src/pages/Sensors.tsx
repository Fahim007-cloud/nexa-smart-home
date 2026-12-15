import React, { useState, useEffect } from 'react';
import { haClient, getMotionSensors, getSystemStatus, type MotionSensorState } from '../services/homeAssistantService';

function formatDateTime(value?: string | null): string {
  if (!value) return 'No data';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export const Sensors: React.FC = () => {
  const [sensors, setSensors] = useState<MotionSensorState[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'all' | 'motion' | 'clear'>('all');

  useEffect(() => {
    let active = true;

    const loadSensors = async () => {
      try {
        const status = await getSystemStatus();
        if (!status?.ha.configured) {
          if (active) {
            setError('Home Assistant is not configured. Add the connection details to backend/.env.');
          }
          return;
        }

        const fetchedSensors = await getMotionSensors();
        if (active) {
          setSensors(fetchedSensors);
          if (fetchedSensors.length === 0) {
            setError('No motion sensors were found in Home Assistant.');
          }
        }
      } catch (err: any) {
        if (active) setError(err.message || 'Failed to load sensors');
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadSensors();

    // Live update from Home Assistant through the backend WebSocket
    const unsubscribeState = haClient.onStateChange((data) => {
      const { entity_id, new_state, entity_name, timestamp, last_changed } = data;
      const entityType = entity_id.split('.')[0];

      if (entityType === 'binary_sensor' && entity_id.includes('motion')) {
        setSensors((prev) =>
          prev.map((sensor) => {
            if (sensor.id === entity_id || sensor.name === entity_name) {
              return {
                ...sensor,
                motionDetected: new_state === 'on',
                unavailable: new_state === 'unavailable',
                lastDetected: new_state === 'on' ? timestamp : sensor.lastDetected,
                lastUpdate: last_changed ?? timestamp,
              };
            }
            return sensor;
          }),
        );
      }
    });

    return () => {
      active = false;
      unsubscribeState();
    };
  }, []);

  const filteredSensors = sensors.filter((sensor) => {
    if (activeTab === 'all') return true;
    if (sensor.unavailable) return false;
    if (activeTab === 'motion') return sensor.motionDetected;
    return !sensor.motionDetected;
  });

  return (
    <div className="min-h-screen bg-gray-50">
      <main className="pt-24 pb-8">
        <div className="max-w-7xl mx-auto px-6">
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 mb-6 border border-gray-100">
            <h2 className="text-2xl font-bold text-gray-900">Motion Sensors</h2>
            <p className="text-gray-500 mb-4">Real-time motion detection across all rooms</p>

            <div className="flex gap-2 mb-4">
              {(
                [
                  ['all', 'All'],
                  ['motion', 'Motion Detected'],
                  ['clear', 'Clear'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setActiveTab(key)}
                  className={`px-3 py-1 rounded-full text-sm font-medium ${
                    activeTab === key ? 'bg-indigo-600 text-white' : 'bg-gray-200 text-gray-600'
                  } transition-colors`}
                >
                  {label}
                </button>
              ))}
            </div>

            {error && (
              <div className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                {error}
              </div>
            )}

            {loading ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 animate-pulse">
                <div className="h-24 bg-gray-100 rounded-xl" />
                <div className="h-24 bg-gray-100 rounded-xl" />
                <div className="h-24 bg-gray-100 rounded-xl" />
                <div className="h-24 bg-gray-100 rounded-xl" />
              </div>
            ) : filteredSensors.length === 0 ? (
              <div className="text-center py-12">
                <p className="text-gray-500">No sensors match this filter</p>
                <p className="text-sm text-gray-400 mt-1">Change the filter or check Home Assistant</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {filteredSensors.map((sensor) => {
                  const unavailable = sensor.unavailable === true;
                  return (
                    <div
                      key={sensor.id}
                      className={`rounded-xl p-4 border ${
                        unavailable
                          ? 'border-gray-200 bg-gray-50'
                          : sensor.motionDetected
                            ? 'border-red-200 bg-red-50'
                            : 'border-gray-100 bg-white/80'
                      }`}
                    >
                      <div className="flex items-center gap-2 mb-1">
                        <div
                          className={`w-2 h-2 rounded-full ${
                            unavailable
                              ? 'bg-gray-400'
                              : sensor.motionDetected
                                ? 'bg-red-500 animate-pulse'
                                : 'bg-green-500'
                          }`}
                        />
                        <span className="text-gray-800 font-medium">{sensor.name}</span>
                      </div>
                      <p className="text-sm text-gray-500">{sensor.room || 'No room'}</p>
                      <p
                        className={`text-sm font-medium ${
                          unavailable ? 'text-gray-500' : sensor.motionDetected ? 'text-red-600' : 'text-green-600'
                        }`}
                      >
                        {unavailable ? 'Unavailable' : sensor.motionDetected ? 'Motion Detected' : 'Clear'}
                      </p>
                      <p className="text-xs text-gray-400 mt-1">
                        Last detected: {formatDateTime(sensor.lastDetected)}
                      </p>
                      <p className="text-xs text-gray-400">
                        Last update: {formatDateTime(sensor.lastUpdate)}
                      </p>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 border border-gray-100">
            <h3 className="text-xl font-medium text-gray-700">Sensor Statistics</h3>
            <div className="grid grid-cols-3 gap-4 mt-4">
              <div>
                <p className="text-2xl font-bold text-indigo-600">{sensors.length}</p>
                <p className="text-sm text-gray-500">Total Sensors</p>
              </div>
              <div>
                <p className="text-2xl font-bold text-green-600">
                  {sensors.filter((s) => !s.unavailable && s.motionDetected).length}
                </p>
                <p className="text-sm text-gray-500">With Motion</p>
              </div>
              <div>
                <p className="text-2xl font-bold text-red-600">
                  {sensors.filter((s) => !s.unavailable && !s.motionDetected).length}
                </p>
                <p className="text-sm text-gray-500">Clear</p>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};
