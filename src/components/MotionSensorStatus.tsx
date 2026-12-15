import type { MotionSensorState } from '../services/homeAssistantService';

interface MotionSensorStatusProps {
  sensor: MotionSensorState;
}

export const MotionSensorStatus: React.FC<MotionSensorStatusProps> = ({ sensor }) => {
  const unavailable = sensor.unavailable === true;
  const isMotionDetected = !unavailable && sensor.motionDetected;

  const statusText = unavailable ? 'Unavailable' : isMotionDetected ? 'Motion Detected' : 'Clear';
  const statusClass = unavailable ? 'text-gray-500' : isMotionDetected ? 'text-red-600' : 'text-green-600';
  const dotClass = unavailable ? 'bg-gray-400' : isMotionDetected ? 'bg-red-500 animate-pulse' : 'bg-green-500';

  return (
    <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-gray-100 min-w-0">
      <div className={`w-2 h-2 rounded-full flex-shrink-0 ${dotClass}`} />
      <div className="min-w-0">
        <p className="text-sm text-gray-700 font-medium truncate">{sensor.name}</p>
        <p className={`text-xs font-semibold ${statusClass}`}>{statusText}</p>
      </div>
    </div>
  );
};
