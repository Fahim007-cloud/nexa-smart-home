// Central backend configuration for NEXA.
// Set VITE_API_URL in the build environment or in .env files.
// VITE_WS_URL is optional; when it is empty, the WebSocket URL is derived from
// VITE_API_URL (https -> wss, http -> ws) with the /ws path.
const PROD_BACKEND_URL = 'https://nexa-smart-home-backend.onrender.com';
const DEV_BACKEND_PORT = '3001';

function trimTrailingSlash(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function deriveWebSocketUrl(baseUrl: string): string {
  const wsBase = baseUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  return wsBase.endsWith('/ws') ? wsBase : `${wsBase}/ws`;
}

export function getBackendUrls(): { baseUrl: string; wsUrl: string } {
  const envBase = trimTrailingSlash(import.meta.env.VITE_API_URL || '');
  const envWs = trimTrailingSlash(import.meta.env.VITE_WS_URL || '');

  let baseUrl = envBase;

  if (!baseUrl) {
    if (import.meta.env.PROD) {
      baseUrl = PROD_BACKEND_URL;
    } else if (typeof window === 'undefined' || !window.location.hostname) {
      baseUrl = `http://localhost:${DEV_BACKEND_PORT}`;
    } else {
      // In development, use the page hostname so localhost, LAN and Tailscale addresses work.
      const { protocol, hostname } = window.location;
      const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
      const httpProtocol = protocol === 'https:' ? 'https:' : 'http:';
      baseUrl = `${httpProtocol}//${host}:${DEV_BACKEND_PORT}`;
    }
  }

  const wsUrl = envWs || deriveWebSocketUrl(baseUrl);
  return { baseUrl, wsUrl };
}
