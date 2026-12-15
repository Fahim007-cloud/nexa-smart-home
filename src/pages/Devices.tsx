import React from 'react';
import { LightControlCard } from '../components/LightControlCard';
import { haClient, getLights, getRooms, type LightState, type Room } from '../services/homeAssistantService';

export const Devices: React.FC = () => {
  const [lights, setLights] = React.useState<LightState[]>([]);
  const [rooms, setRooms] = React.useState<Room[]>([]);
  const [loading, setLoading] = React.useState<boolean>(true);

  React.useEffect(() => {
    let ignored = false;

    const loadData = async () => {
      setLoading(true);

      try {
        const [fetchedLights, fetchedRooms] = await Promise.all([getLights(), getRooms()]);
        if (!ignored) {
          setLights(fetchedLights);
          setRooms(fetchedRooms);
        }
      } catch (err) {
        console.error('Failed to load devices:', err);
      } finally {
        if (!ignored) setLoading(false);
      }
    };

    loadData();

    // WebSocket state change listener for instant light updates
    const unsubscribeState = haClient.onStateChange((data) => {
      const { entity_id, new_state, entity_name, last_changed } = data;
      const entityType = entity_id.split('.')[0];

      if (entityType === 'light') {
        setLights((prev) =>
          prev.map((light) => {
            if (light.id === entity_id || light.name === entity_name) {
              return {
                ...light,
                state: new_state,
                available: new_state !== 'unavailable',
                lastChanged: last_changed ?? light.lastChanged,
              };
            }
            return light;
          }),
        );
      }
    });

    // WebSocket connection listener
    const unsubscribeConnection = haClient.onConnectionChange(() => {
      // Connection status handled by ConnectionStatusIndicator component
    });

    return () => {
      ignored = true;
      unsubscribeState();
      unsubscribeConnection();
    };
  }, []);

  return (
    <div className="min-h-screen bg-gray-50">
      <main className="pt-24 pb-8">
        <div className="max-w-7xl mx-auto px-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div>
              <h2 className="text-2xl font-bold text-gray-900">Light Controls</h2>
              {loading ? (
                <div className="space-y-4 animate-pulse">
                  <div className="h-24 bg-gray-100 rounded-2xl" />
                  <div className="h-24 bg-gray-100 rounded-2xl" />
                  <div className="h-24 bg-gray-100 rounded-2xl" />
                </div>
              ) : lights.length === 0 ? (
                <div className="bg-white/80 rounded-2xl p-6 border border-gray-100">
                  <p className="text-gray-500">No lights found in Home Assistant</p>
                  <p className="text-sm text-gray-400 mt-1">Check the connection status in Settings</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {lights.map((light) => (
                    <LightControlCard key={light.id} light={light} />
                  ))}
                </div>
              )}
            </div>
            <div>
              <h2 className="text-2xl font-bold text-gray-900">Rooms</h2>
              {loading ? (
                <div className="grid grid-cols-2 gap-4 animate-pulse">
                  <div className="h-20 bg-gray-100 rounded-2xl" />
                  <div className="h-20 bg-gray-100 rounded-2xl" />
                  <div className="h-20 bg-gray-100 rounded-2xl" />
                  <div className="h-20 bg-gray-100 rounded-2xl" />
                </div>
              ) : rooms.length === 0 ? (
                <div className="bg-white/80 rounded-2xl p-6 border border-gray-100">
                  <p className="text-gray-500">No rooms found</p>
                  <p className="text-sm text-gray-400 mt-1">Rooms need a "room" attribute in Home Assistant</p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-4">
                  {rooms.map((room) => (
                    <div key={room.id} className="bg-white/80 backdrop-blur-sm rounded-2xl p-4 border border-gray-100">
                      <div className="flex items-center gap-2 mb-1">
                        <div className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
                        <span className="text-gray-600 font-medium">{room.name}</span>
                      </div>
                      <p className="text-sm text-gray-500">{room.devices?.length || 0} devices</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};