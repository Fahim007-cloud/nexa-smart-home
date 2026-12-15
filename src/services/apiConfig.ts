// Backend runs on port 3001 on the same host that serves this page.
// Using the page hostname keeps localhost working and also makes the app work
// when it is opened from another device through a LAN or Tailscale address.
// VITE_API_URL and VITE_WS_URL can override these defaults when needed.
const BACKEND_PORT = '3001';

export function getBackendUrls(): { baseUrl: string; wsUrl: string } {
  const envBase = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
  const envWs = (import.meta.env.VITE_WS_URL || '').trim();

  if (typeof window === 'undefined' || !window.location.hostname) {
    return {
      baseUrl: envBase || `http://localhost:${BACKEND_PORT}`,
      wsUrl: envWs || `ws://localhost:${BACKEND_PORT}/ws`,
    };
  }

  const { protocol, hostname } = window.location;
  const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  const httpProtocol = protocol === 'https:' ? 'https:' : 'http:';
  const wsProtocol = protocol === 'https:' ? 'wss:' : 'ws:';

  return {
    baseUrl: envBase || `${httpProtocol}//${host}:${BACKEND_PORT}`,
    wsUrl: envWs || `${wsProtocol}//${host}:${BACKEND_PORT}/ws`,
  };
}
