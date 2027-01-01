import type { SecurityStoreDiagnostics } from './redis.js';
import type { TailscaleDiagnostics } from './tailscaleReadiness.js';

export type ReadinessIssueCode =
  | 'storage_unavailable'
  | 'security_store_not_configured'
  | 'security_store_unavailable'
  | 'tailscale_unavailable'
  | 'home_assistant_not_configured'
  | 'home_assistant_unavailable';

export type ReadinessHaRestStatus = 'connected' | 'disconnected' | 'error';
export type ReadinessHaWsStatus = 'connected' | 'connecting' | 'disconnected' | 'error';

export interface ReadinessStorageDiagnostics {
  configured: boolean;
  connected: boolean;
  strictMode: boolean;
  writesAvailable: boolean;
  mode: 'json' | 'postgres';
  activeBackend: 'json' | 'json-fallback' | 'postgres';
  fallbackActive: boolean;
  outboxPending: number;
}

export interface ReadinessInput {
  production: boolean;
  storage: ReadinessStorageDiagnostics;
  securityStore: SecurityStoreDiagnostics;
  tailscale: TailscaleDiagnostics;
  homeAssistant: {
    configured: boolean;
    rest: ReadinessHaRestStatus;
    ws: ReadinessHaWsStatus;
    proxyConfigured: boolean;
  };
}

export interface ReadinessSnapshot {
  ready: boolean;
  status: 'ready' | 'degraded';
  issues: ReadinessIssueCode[];
  securityStore: {
    configured: boolean;
    required: boolean;
    ready: boolean;
    status: SecurityStoreDiagnostics['status'];
  };
  tailscale: {
    managed: boolean;
    required: boolean;
    ready: boolean;
    status: TailscaleDiagnostics['status'];
  };
  homeAssistant: {
    configured: boolean;
    required: boolean;
    ready: boolean;
    rest: ReadinessHaRestStatus;
    ws: ReadinessHaWsStatus;
    proxyConfigured: boolean;
  };
}

export function evaluateReadiness(input: ReadinessInput): ReadinessSnapshot {
  const issues: ReadinessIssueCode[] = [];
  const { production, storage, securityStore, tailscale, homeAssistant } = input;

  const storageReady = production
    ? storage.configured && storage.connected && storage.writesAvailable
    : !storage.configured || storage.connected || storage.writesAvailable;
  if (!storageReady) issues.push('storage_unavailable');

  const securityStoreReady = securityStore.configured && securityStore.ready;
  if (!securityStore.configured) issues.push('security_store_not_configured');
  else if (!securityStoreReady) issues.push('security_store_unavailable');

  const tailscaleRequired = production || tailscale.managed;
  const tailscaleReady = tailscale.managed && tailscale.ready;
  if (tailscaleRequired && !tailscaleReady) issues.push('tailscale_unavailable');

  const haRequired = production || homeAssistant.configured;
  const haReady = homeAssistant.configured && homeAssistant.rest === 'connected';
  if (production && !homeAssistant.configured) issues.push('home_assistant_not_configured');
  else if (haRequired && !haReady) issues.push('home_assistant_unavailable');

  const ready = issues.length === 0;
  const degraded = (storage.configured && !storage.connected) || !ready;

  return {
    ready,
    status: degraded ? 'degraded' : 'ready',
    issues,
    securityStore: {
      configured: securityStore.configured,
      required: true,
      ready: securityStoreReady,
      status: securityStore.status,
    },
    tailscale: {
      managed: tailscale.managed,
      required: tailscaleRequired,
      ready: tailscaleReady,
      status: tailscale.status,
    },
    homeAssistant: {
      configured: homeAssistant.configured,
      required: haRequired,
      ready: haReady,
      rest: homeAssistant.rest,
      ws: homeAssistant.ws,
      proxyConfigured: homeAssistant.proxyConfigured,
    },
  };
}
