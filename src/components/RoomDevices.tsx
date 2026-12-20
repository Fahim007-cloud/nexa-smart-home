import { Lightbulb } from 'lucide-react';
import { LightControlCard } from './LightControlCard';
import type { LightState } from '../services/homeAssistantService';
import { EmptyState } from './ui';

interface RoomDevicesProps {
  lights: LightState[];
  onLightToggle: (lightId: string, newState: 'on' | 'off') => void;
}

export const RoomDevices: React.FC<RoomDevicesProps> = ({
  lights,
  onLightToggle,
}) => {
  if (lights.length === 0) {
    return (
      <EmptyState
        icon={<Lightbulb className="h-5 w-5" aria-hidden="true" />}
        title="No lights configured"
        description="Lights from Home Assistant will appear here automatically."
      />
    );
  }

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {lights.map((light) => (
        <LightControlCard key={light.id} light={light} onToggle={onLightToggle} />
      ))}
    </div>
  );
};
