import { useSystemStatus } from '../hooks/useSystemStatus';
import type { HaConnectionState } from '../services/homeAssistantService';

type DisplayState = HaConnectionState;

const stateStyle: Record<DisplayState, { dot: string; text: string; label: string }> = {
  connected: { dot: 'bg-green-500', text: 'text-green-600', label: 'Connected' },
  connecting: { dot: 'bg-amber-400 animate-pulse', text: 'text-amber-600', label: 'Connecting' },
  disconnected: { dot: 'bg-gray-400', text: 'text-gray-500', label: 'Disconnected' },
  error: { dot: 'bg-red-500', text: 'text-red-600', label: 'Error' },
};

const StatusRow: React.FC<{ label: string; state: DisplayState }> = ({ label, state }) => {
  const style = stateStyle[state];
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <span className="text-sm text-gray-600">{label}</span>
      <span className="flex items-center gap-2">
        <span className={`w-2 h-2 rounded-full ${style.dot}`} />
        <span className={`text-sm font-medium ${style.text}`}>{style.label}</span>
      </span>
    </div>
  );
};

export const ConnectionStatusIndicator: React.FC = () => {
  const { status, loading, retrying, retry } = useSystemStatus();
  const ha = status?.ha;

  const backendState: DisplayState = loading && !status ? 'connecting' : status ? 'connected' : 'error';
  const restState: DisplayState = !status ? (loading ? 'connecting' : 'error') : ha?.configured ? ha.rest : 'disconnected';
  const wsState: DisplayState = !status ? (loading ? 'connecting' : 'error') : ha?.configured ? ha.ws : 'disconnected';

  const lastSync = ha?.lastSync
    ? new Date(ha.lastSync).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'No data yet';

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-5 border border-gray-100">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-semibold text-gray-900">Connection Status</h3>
        <span className="text-xs text-gray-400">Last sync: {lastSync}</span>
      </div>

      <div className="divide-y divide-gray-100">
        <StatusRow label="Backend" state={backendState} />
        <StatusRow label="Home Assistant REST API" state={restState} />
        <StatusRow label="Home Assistant WebSocket" state={wsState} />
      </div>

      {ha && !ha.configured && (
        <p className="mt-2 text-xs text-amber-600">
          Home Assistant is not configured. Set HA_BASE_URL and HA_ACCESS_TOKEN in backend/.env.
        </p>
      )}
      {ha?.configured && ha.wsError && ha.ws !== 'connected' && (
        <p className="mt-2 text-xs text-red-500">{ha.wsError}</p>
      )}

      <button
        onClick={() => void retry()}
        disabled={retrying}
        className="mt-3 w-full py-2 rounded-lg text-sm font-medium text-indigo-600 bg-indigo-50 hover:bg-indigo-100 transition-colors disabled:opacity-60"
      >
        {retrying ? 'Retrying...' : 'Retry Connection'}
      </button>
    </div>
  );
};
