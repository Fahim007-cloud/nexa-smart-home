import fs from 'node:fs';
import path from 'node:path';

export const TAILSCALE_READY_FILE_ENV = 'NEXA_TAILSCALE_READY_FILE';

export type TailscaleDiagnosticStatus = 'unmanaged' | 'initializing' | 'connected';

export interface TailscaleDiagnostics {
  managed: boolean;
  ready: boolean;
  status: TailscaleDiagnosticStatus;
}

// The container entrypoint points NEXA_TAILSCALE_READY_FILE at a marker that
// exists only while the Tailscale worker reports a successful `tailscale up`.
// Direct Node launches have no marker and are reported as unmanaged.
export function getTailscaleDiagnostics(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (filePath: string) => boolean = (filePath) => fs.existsSync(filePath),
): TailscaleDiagnostics {
  const markerPath = (env[TAILSCALE_READY_FILE_ENV] || '').trim();
  if (!markerPath) return { managed: false, ready: false, status: 'unmanaged' };
  const ready = fileExists(path.resolve(markerPath));
  return {
    managed: true,
    ready,
    status: ready ? 'connected' : 'initializing',
  };
}
