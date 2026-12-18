import React, { useState, useEffect } from 'react';
import { ConnectionStatusIndicator } from '../components/ConnectionStatusIndicator';
import { MfaSecurityCard } from '../components/MfaSecurityCard';
import { getTimers, saveTimer, deleteTimer, type LightTimer } from '../services/homeAssistantService';

export const Settings: React.FC = () => {
  const [timers, setTimers] = useState<LightTimer[]>([]);
  const [loading, setLoading] = useState(true);
  const [newTimer, setNewTimer] = useState({
    lightId: '',
    lightName: '',
    room: '',
    delayMinutes: 5,
    isEnabled: true,
  });
  const loadTimers = async () => {
    try {
      const fetchedTimers = await getTimers();
      setTimers(fetchedTimers);
    } catch (err) {
      console.error('Failed to load timers:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadTimers();
  }, []);

  const handleSaveTimer = async () => {
    if (!newTimer.lightId || !newTimer.lightName) return;

    try {
      await saveTimer(newTimer);
      setNewTimer({
        lightId: '',
        lightName: '',
        room: '',
        delayMinutes: 5,
        isEnabled: true,
      });
      await loadTimers();
    } catch (err) {
      console.error('Failed to save timer:', err);
    }
  };

  const handleToggleTimer = async (timer: LightTimer) => {
    try {
      await saveTimer({ ...timer, isEnabled: !timer.isEnabled });
      await loadTimers();
    } catch (err) {
      console.error('Failed to toggle timer:', err);
    }
  };

  const handleDeleteTimer = async (id: string) => {
    if (!confirm('Delete this timer?')) return;
    try {
      await deleteTimer(id);
      await loadTimers();
    } catch (err) {
      console.error('Failed to delete timer:', err);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50">
      <main className="pt-24 pb-8">
        <div className="max-w-7xl mx-auto px-6">
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-8 mb-8 border border-gray-100">
            <h2 className="text-3xl font-bold text-gray-900 mb-6">Settings</h2>
            <p className="text-gray-500 mb-8">Configure your NEXA Smart Home preferences</p>
          </div>

          {/* Home Assistant Connection */}
          <div className="mb-8">
            <ConnectionStatusIndicator />
          </div>

          {/* Stage 5 MFA security */}
          <MfaSecurityCard />

          {/* Automatic Light Timers */}
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 mb-8 border border-gray-100">
            <h3 className="text-lg font-medium text-gray-900 mb-4">Automatic Light Timers</h3>
            <p className="text-sm text-gray-500 mb-4">Set lights to turn off automatically after a delay</p>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Light Entity ID</label>
                <input
                  type="text"
                  value={newTimer.lightId}
                  onChange={(e) => setNewTimer({ ...newTimer, lightId: e.target.value })}
                  placeholder="e.g., light.living_room"
                  className="w-full px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Light Name</label>
                <input
                  type="text"
                  value={newTimer.lightName}
                  onChange={(e) => setNewTimer({ ...newTimer, lightName: e.target.value })}
                  placeholder="e.g., Living Room Light"
                  className="w-full px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Delay (minutes)</label>
                <input
                  type="number"
                  value={newTimer.delayMinutes}
                  onChange={(e) => setNewTimer({ ...newTimer, delayMinutes: parseInt(e.target.value) || 5 })}
                  min="1"
                  className="w-full px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
                />
              </div>
            </div>
            <div className="flex items-center gap-2 mb-6">
              <input
                type="checkbox"
                checked={newTimer.isEnabled}
                onChange={(e) => setNewTimer({ ...newTimer, isEnabled: e.target.checked })}
                className="w-4 h-4 text-indigo-600 bg-gray-100 border-gray-300 rounded focus:ring-indigo-500 focus:ring-2"
              />
              <label className="text-sm text-gray-600">Enable timer when created</label>
            </div>
            <button
              onClick={handleSaveTimer}
              className="w-full py-3 bg-indigo-600 text-white rounded-lg font-medium hover:bg-indigo-500 transition-colors disabled:opacity-50"
              disabled={!newTimer.lightId || !newTimer.lightName}
            >
              Add Timer
            </button>
          </div>

          {/* Timers List */}
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 border border-gray-100">
            <h3 className="text-lg font-medium text-gray-900 mb-4">Active Timers</h3>
            {loading ? (
              <p className="text-gray-500">Loading timers...</p>
            ) : timers.length === 0 ? (
              <p className="text-gray-500">No timers configured</p>
            ) : (
              <div className="space-y-3">
                {timers.map((timer) => (
                  <div key={timer.id} className="flex items-center justify-between p-3 bg-gray-50 rounded-lg border border-gray-100">
                    <div className="flex-1">
                      <p className="text-sm font-medium text-gray-900">{timer.lightName}</p>
                      <p className="text-xs text-gray-500">{timer.lightId} {timer.room ? `• ${timer.room}` : ''}</p>
                      <p className="text-xs text-gray-500 mt-1">Auto-off after {timer.delayMinutes} minute{s(timer.delayMinutes)}</p>
                    </div>
                    <div className="flex items-center gap-3">
                      <button
                        onClick={() => handleToggleTimer(timer)}
                        className={`p-2 rounded-lg transition-colors ${timer.isEnabled ? 'bg-green-100 text-green-600 hover:bg-green-200' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}
                        title={timer.isEnabled ? 'Disable timer' : 'Enable timer'}
                      >
                        {timer.isEnabled ? '✓' : '○'}
                      </button>
                      <button
                        onClick={() => handleDeleteTimer(timer.id)}
                        className="text-xs text-red-500 hover:text-red-700 font-medium"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <h3 className="text-lg font-medium text-gray-600">About NEXA</h3>
            <p className="text-sm text-gray-500">
              NEXA Smart Home v1.0.0<br />
              Premium smart home management interface
            </p>
          </div>
        </div>
      </main>
    </div>
  );
};

function s(n: number): string {
  return n === 1 ? '' : 's';
}