import { RefreshCw, Wifi } from 'lucide-react';
import { useSystemStatus } from '../hooks/useSystemStatus';
import type { HaConnectionState } from '../services/homeAssistantService';
import { Alert, Button, Card, cn } from './ui';

type DisplayState = HaConnectionState;

const stateStyle: Record<
  DisplayState,
  { dot: string; text: string; label: string; box: string }
> = {
  connected: {
    dot: 'bg-nexa-gold shadow-[0_0_10px_rgba(212,175,55,0.75)]',
    text: 'text-white',
    label: 'Connected',
    box: 'border-nexa-gold/30 bg-nexa-gold/10',
  },
  connecting: {
    dot: 'bg-white/20 animate-pulse',
    text: 'text-white/55',
    label: 'Connecting',
    box: 'border-white/15 bg-white/[0.05]',
  },
  disconnected: {
    dot: 'bg-white/20',
    text: 'text-white/55',
    label: 'Disconnected',
    box: 'border-white/15 bg-white/[0.05]',
  },
  error: {
    dot: 'border-2 border-nexa-gold bg-transparent',
    text: 'text-white',
    label: 'Error',
    box: 'border-nexa-gold/35 bg-nexa-gold/10',
  },
};

const StatusRow: React.FC<{ label: string; state: DisplayState }> = ({ label, state }) => {
  const style = stateStyle[state];
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <span className="text-sm text-white/65">{label}</span>
      <span className="flex items-center gap-2">
        <span className={cn('h-2 w-2 shrink-0 rounded-full', style.dot)} aria-hidden="true" />
        <span className={cn('text-xs font-semibold sm:text-sm', style.text)}>{style.label}</span>
      </span>
    </div>
  );
};

export const ConnectionStatusIndicator: React.FC = () => {
  const { status, loading, retrying, retry } = useSystemStatus();
  const ha = status?.ha;

  const backendState: DisplayState = loading && !status ? 'connecting' : status ? 'connected' : 'error';
  const restState: DisplayState = !status
    ? loading
      ? 'connecting'
      : 'error'
    : ha?.configured
      ? ha.rest
      : 'disconnected';
  const wsState: DisplayState = !status
    ? loading
      ? 'connecting'
      : 'error'
    : ha?.configured
      ? ha.ws
      : 'disconnected';

  const lastSync = ha?.lastSync
    ? new Date(ha.lastSync).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : 'No data yet';

  return (
    <Card className="flex h-full flex-col p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <span
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
            aria-hidden="true"
          >
            <Wifi className="h-[1.15rem] w-[1.15rem]" />
          </span>
          <div className="min-w-0">
            <h3 className="font-display text-base font-semibold text-white">System fabric</h3>
            <p className="mt-0.5 truncate text-[11px] text-white/55">Last sync: {lastSync}</p>
          </div>
        </div>
      </div>

      <div className="mt-4 flex-1 divide-y divide-white/10">
        <StatusRow label="Backend" state={backendState} />
        <StatusRow label="Home Assistant REST" state={restState} />
        <StatusRow label="Home Assistant WebSocket" state={wsState} />
      </div>

      {ha && !ha.configured && (
        <Alert className="mt-3">
          Home Assistant is not configured. Set HA_BASE_URL and HA_ACCESS_TOKEN in backend/.env.
        </Alert>
      )}
      {ha?.configured && ha.wsError && ha.ws !== 'connected' && (
        <Alert className="mt-3" role="alert">
          {ha.wsError}
        </Alert>
      )}

      <Button
        variant="outline"
        size="sm"
        className="mt-4 w-full"
        onClick={() => void retry()}
        disabled={retrying}
        loading={retrying}
      >
        {!retrying && <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
        {retrying ? 'Retrying…' : 'Retry connection'}
      </Button>
    </Card>
  );
};
