import { RefreshCw, Wifi } from 'lucide-react';
import { useSystemStatus } from '../hooks/useSystemStatus';
import type { HaConnectionState } from '../services/homeAssistantService';
import { Button, Card, cn } from './ui';

type Tone = 'connected' | 'connecting' | 'disconnected' | 'unknown';

const toneStyles: Record<Tone, { dot: string; text: string; label: string }> = {
  connected: {
    dot: 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]',
    text: 'text-emerald-300',
    label: 'Connected',
  },
  connecting: {
    dot: 'animate-pulse bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.55)]',
    text: 'text-amber-300',
    label: 'Connecting',
  },
  disconnected: {
    dot: 'bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.55)]',
    text: 'text-rose-300',
    label: 'Disconnected',
  },
  unknown: {
    dot: 'bg-white/35',
    text: 'text-white/55',
    label: 'Unavailable',
  },
};

function stateToTone(state: HaConnectionState): Tone {
  if (state === 'connected') return 'connected';
  if (state === 'connecting') return 'connecting';
  if (state === 'disconnected' || state === 'error') return 'disconnected';
  return 'unknown';
}

interface StatusItemProps {
  label: string;
  value: string;
  tone: Tone;
  hint?: string;
  className?: string;
}

const StatusItem: React.FC<StatusItemProps> = ({ label, value, tone, hint, className }) => {
  const style = toneStyles[tone];
  return (
    <div
      className={cn(
        'min-w-0 rounded-2xl border border-white/[0.07] bg-white/[0.035] px-3 py-2.5 sm:px-3.5 sm:py-3',
        className,
      )}
    >
      <p className="flex items-start gap-2 text-[10px] font-semibold uppercase leading-tight tracking-[0.1em] text-white/45">
        <span className={cn('mt-1 h-1.5 w-1.5 shrink-0 rounded-full', style.dot)} aria-hidden="true" />
        <span className="min-w-0 break-words">{label}</span>
      </p>
      <p className={cn('mt-1.5 min-h-[1.25rem] truncate font-display text-sm font-semibold', style.text)}>
        {value}
      </p>
      {hint && <p className="mt-0.5 truncate text-[11px] text-white/45">{hint}</p>}
    </div>
  );
};

interface ConnectionStatusIndicatorProps {
  connectedDevices?: number | null;
  availableDevices?: number | null;
  lastSyncOverride?: string | null;
  systemStatus?: ReturnType<typeof useSystemStatus>;
}

const formatSyncTime = (timestamp: string | null | undefined): string => {
  if (!timestamp) return 'No data yet';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'No data yet';
  return date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
};

const ConnectionStatusCard: React.FC<{
  system: ReturnType<typeof useSystemStatus>;
  connectedDevices?: number | null;
  availableDevices?: number | null;
  lastSyncOverride?: string | null;
}> = ({ system, connectedDevices = null, availableDevices = null, lastSyncOverride }) => {
  const { status, loading, retrying, retry } = system;
  const ha = status?.ha;

  const backendTone: Tone = loading && !status ? 'connecting' : status ? 'connected' : 'disconnected';
  const restTone: Tone = !status
    ? loading
      ? 'connecting'
      : 'unknown'
    : !ha?.configured
      ? 'unknown'
      : stateToTone(ha.rest);
  const wsTone: Tone = !status
    ? loading
      ? 'connecting'
      : 'unknown'
    : !ha?.configured
      ? 'unknown'
      : stateToTone(ha.ws);

  const backendValue = backendTone === 'connected' ? 'Connected' : loading && !status ? 'Connecting' : 'Disconnected';
  const restValue = !ha?.configured
    ? 'Unavailable'
    : restTone === 'connected'
      ? 'Connected'
      : restTone === 'connecting'
        ? 'Connecting'
        : restTone === 'disconnected'
          ? 'Disconnected'
          : 'Unknown';
  const wsValue = !ha?.configured
    ? 'Unavailable'
    : wsTone === 'connected'
      ? 'Connected'
      : wsTone === 'connecting'
        ? 'Connecting'
        : wsTone === 'disconnected'
          ? 'Disconnected'
          : 'Unknown';

  const lastSync = ha?.lastSync || lastSyncOverride || null;
  const lastSyncLabel = formatSyncTime(lastSync);
  const devicesKnown = typeof connectedDevices === 'number';
  const devicesValue = devicesKnown ? String(connectedDevices) : '—';
  const devicesHint = devicesKnown
    ? typeof availableDevices === 'number'
      ? `${availableDevices} available`
      : undefined
    : 'Not available';

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
            aria-hidden="true"
          >
            <Wifi className="h-[1.15rem] w-[1.15rem]" />
          </span>
          <div className="min-w-0">
            <h3 className="font-display text-base font-semibold text-white">System status</h3>
            <p className="mt-0.5 text-[11px] text-white/55">Live connection health</p>
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="min-h-10 px-3.5"
          onClick={() => void retry()}
          disabled={retrying}
          loading={retrying}
        >
          {!retrying && <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
          {retrying ? 'Retrying…' : 'Retry'}
        </Button>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-2 min-[360px]:grid-cols-2 lg:grid-cols-5">
        <StatusItem label="Backend connection" value={backendValue} tone={backendTone} />
        <StatusItem label="Home Assistant REST" value={restValue} tone={restTone} />
        <StatusItem label="Home Assistant WebSocket" value={wsValue} tone={wsTone} />
        <StatusItem
          label="Connected devices"
          value={devicesValue}
          tone={devicesKnown ? 'connected' : 'unknown'}
          hint={devicesHint}
        />
        <StatusItem
          label="Last synchronisation"
          value={lastSyncLabel}
          tone={lastSync ? 'connected' : 'unknown'}
          className="min-[360px]:col-span-2 lg:col-span-1"
        />
      </div>

      {ha && !ha.configured && (
        <p className="mt-3 text-xs leading-relaxed text-white/55">
          Home Assistant is not configured. Set HA_BASE_URL and HA_ACCESS_TOKEN in backend/.env.
        </p>
      )}
      {ha?.configured && ha.wsError && ha.ws !== 'connected' && (
        <p role="alert" className="mt-3 text-xs leading-relaxed text-amber-200/80">
          {ha.wsError}
        </p>
      )}
    </Card>
  );
};

const ConnectionStatusWithHook: React.FC<Omit<ConnectionStatusIndicatorProps, 'systemStatus'>> = (
  props,
) => {
  const system = useSystemStatus();
  return <ConnectionStatusCard system={system} {...props} />;
};

export const ConnectionStatusIndicator: React.FC<ConnectionStatusIndicatorProps> = ({
  systemStatus,
  ...props
}) => {
  if (systemStatus) {
    return <ConnectionStatusCard system={systemStatus} {...props} />;
  }
  return <ConnectionStatusWithHook {...props} />;
};
