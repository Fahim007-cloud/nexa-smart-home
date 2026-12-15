import { LightControlCard } from './LightControlCard';
import type { LightState } from '../services/homeAssistantService';

interface RoomDevicesProps {
  lights: LightState[];
  onLightToggle: (lightId: string, newState: 'on' | 'off') => void;
}

export const RoomDevices: React.FC<RoomDevicesProps> = ({
  lights,
  onLightToggle,
}) => {
  return (
    <div className="space-y-4">
      {lights.length === 0 ? (
        <p className="text-gray-500 text-sm">No devices configured</p>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          {lights.map((light) => (
            <LightControlCard
              key={light.id}
              light={light}
              onToggle={onLightToggle}
            />
          ))}
        </div>
      )}
    </div>
  );
};