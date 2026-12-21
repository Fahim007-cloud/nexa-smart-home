import { useEffect, useState } from 'react';
import { AlertCircle, Lightbulb, MapPin } from 'lucide-react';
import type { LightState } from '../services/homeAssistantService';
import { toggleLight } from '../services/homeAssistantService';
import { Badge, Toggle, cn } from './ui';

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

  const brightness = unavailable
    ? null
    : typeof light.brightnessPct === 'number'
      ? light.brightnessPct
      : typeof light.brightness === 'number'
        ? Math.round((light.brightness / 255) * 100)
        : null;

  const statusLabel = unavailable ? 'Unavailable' : isOn ? 'On' : 'Off';

  return (
    <div
      className={cn(
        'surface card-hover group relative min-w-0 overflow-hidden p-3 sm:p-4',
        isOn && 'border-nexa-gold/40',
        unavailable && 'opacity-80',
      )}
    >
      <span
        className={cn(
          'pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-nexa-gold via-gold-200 to-transparent transition-opacity duration-500',
          isOn && !unavailable ? 'opacity-100' : 'opacity-0',
        )}
        aria-hidden="true"
      />

      <div className="flex items-center justify-between gap-2">
        <span
          className={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition-colors duration-300 sm:h-8 sm:w-8 sm:rounded-xl',
            isOn && !unavailable
              ? 'border-nexa-gold/40 bg-nexa-gold/10 text-gold-light'
              : 'border-white/[0.08] bg-white/[0.05] text-white/42',
          )}
          aria-hidden="true"
        >
          <Lightbulb className="h-3.5 w-3.5 sm:h-4 sm:w-4" strokeWidth={1.8} />
        </span>

        <Toggle
          checked={isOn}
          onChange={handleToggle}
          label={`Toggle ${light.name}`}
          disabled={unavailable}
          loading={isToggling}
        />
      </div>

      <div className="mt-2.5 min-w-0">
        <h3
          className="line-clamp-2 break-words font-display text-[13px] font-semibold leading-snug text-white sm:text-base"
          title={light.name}
        >
          {light.name}
        </h3>
        {light.room?.trim() && (
          <p className="mt-1 flex min-w-0 items-center gap-1 text-[10px] text-white/55 sm:gap-1.5 sm:text-[11px]">
            <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{light.room}</span>
          </p>
        )}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 sm:mt-3">
        <Badge tone={isOn && !unavailable ? 'gold' : 'neutral'}>
          <span
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              isOn && !unavailable ? 'bg-nexa-gold' : 'bg-white/20',
            )}
            aria-hidden="true"
          />
          {statusLabel}
        </Badge>
        <span className="text-[10px] tabular-nums leading-tight text-white/42 sm:text-[11px]">
          {brightness !== null ? `${brightness}% brightness` : 'Brightness not reported'}
        </span>
      </div>

      <div className="mt-2.5 sm:mt-3">
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]"
          role="meter"
          aria-label={`${light.name} reported brightness`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={brightness ?? 0}
        >
          <div
            className={cn(
              'h-full rounded-full transition-[width] duration-500 ease-out',
              isOn && !unavailable
                ? 'bg-gradient-to-r from-gold-500 to-nexa-gold'
                : 'bg-white/20',
            )}
            style={{ width: `${Math.min(100, Math.max(0, brightness ?? 0))}%` }}
          />
        </div>
      </div>

      {error && (
        <p className="mt-2.5 flex items-start gap-1.5 text-[11px] leading-snug text-white/75" role="alert">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gold-light" aria-hidden="true" />
          {error}
        </p>
      )}
    </div>
  );
};
