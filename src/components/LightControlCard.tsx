import { useEffect, useState } from 'react';
import type { LightState } from '../services/homeAssistantService';
import { toggleLight } from '../services/homeAssistantService';

interface LightControlCardProps {
  light: LightState;
  onToggle?: (lightId: string, newState: 'on' | 'off') => void;
}

export const LightControlCard: React.FC<LightControlCardProps> = ({ light, onToggle }) => {
  const [isToggling, setIsToggling] = useState(false);
  const [localState, setLocalState] = useState(light.state);
  const [error, setError] = useState<string | null>(null);

  // Keep the card in sync with Home Assistant state changes
  useEffect(() => {
    setLocalState(light.state);
  }, [light.state]);

  const unavailable = localState === 'unavailable' || localState === 'unknown';
  const isOn = localState === 'on';

  const handleToggle = async () => {
    if (unavailable || isToggling) return;

    setIsToggling(true);
    setError(null);
    try {
      const result = await toggleLight(light.id);
      setLocalState(result.light.state);
      onToggle?.(light.id, result.light.state === 'on' ? 'on' : 'off');
    } catch (err) {
      console.error('Toggle failed:', err);
      setError('Could not change the light');
    } finally {
      setIsToggling(false);
    }
  };

  const toggleButtonClass = unavailable
    ? 'bg-gray-100 text-gray-400'
    : isOn
      ? 'bg-green-100 text-green-600 hover:bg-green-200'
      : 'bg-red-100 text-red-600 hover:bg-red-200';

  const togglingClass = isToggling ? 'opacity-50 cursor-not-allowed' : '';

  const brightness = unavailable
    ? null
    : typeof light.brightnessPct === 'number'
      ? light.brightnessPct
      : typeof light.brightness === 'number'
        ? Math.round((light.brightness / 255) * 100)
        : null;

  return (
    <div className="group bg-white/80 backdrop-blur-sm border border-gray-100 rounded-2xl p-5 shadow-sm transition-all hover:shadow-md hover:border-indigo-200">
      <div className="flex items-start justify-between gap-4">
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-base font-medium text-gray-900">{light.name}</h3>
            {unavailable && (
              <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-gray-200 text-gray-500">
                Unavailable
              </span>
            )}
          </div>
          <p className="text-sm text-gray-500">{light.room || 'No room'}</p>

          <div className="flex items-center gap-2 mt-1">
            <span className={`text-xs font-medium ${isOn ? 'text-green-600' : 'text-gray-500'}`}>
              {unavailable ? 'No state' : isOn ? 'ON' : 'OFF'}
            </span>
            {brightness !== null && isOn && (
              <span className="text-xs text-gray-400">{brightness}% brightness</span>
            )}
          </div>

          {error && <p className="text-xs text-red-500 mt-1">{error}</p>}
        </div>

        <button
          onClick={handleToggle}
          disabled={isToggling || unavailable}
          className={`flex-shrink-0 rounded-lg p-2 transition-colors ${toggleButtonClass} ${togglingClass}`}
          aria-label={`Toggle ${light.name}`}
          aria-pressed={isOn}
        >
          {isOn ? (
            <span className="block h-4 w-4 rounded bg-green-600" />
          ) : (
            <span className="block h-4 w-4 rounded bg-red-600" />
          )}
        </button>
      </div>
    </div>
  );
};
