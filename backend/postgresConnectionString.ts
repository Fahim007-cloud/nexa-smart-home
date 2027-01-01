import { parse as parsePgConnectionString } from 'pg-connection-string';

// Shared PostgreSQL connection-string policy. Test isolation, production
// validation and runtime TLS configuration all use this module so every layer
// resolves the same final host and rejects the same unsafe query parameters.
//
// The installed pg-connection-string parser (the parser used by pg itself)
// applies the last occurrence of duplicate query keys. We validate every
// occurrence before calling it, so duplicate host/TLS parameters cannot bypass
// host isolation or TLS enforcement.

export const TLS_OVERRIDE_URL_PARAMETERS = new Set([
  'ssl',
  'sslmode',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'uselibpqcompat',
  'sslnegotiation',
]);

export type PostgresConnectionStringErrorReason =
  | 'invalid_url'
  | 'conflicting_host'
  | 'duplicate_tls_parameter'
  | 'tls_parameter_not_allowed';

export class PostgresConnectionStringError extends Error {
  readonly code = 'POSTGRES_CONNECTION_STRING_ERROR';

  constructor(
    readonly reason: PostgresConnectionStringErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'PostgresConnectionStringError';
  }
}

function readQueryPairs(connectionString: string): Array<[string, string]> {
  const hashIndex = connectionString.indexOf('#');
  const beforeHash = hashIndex === -1 ? connectionString : connectionString.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf('?');
  if (queryIndex === -1) return [];
  const query = beforeHash.slice(queryIndex + 1);
  return [...new URLSearchParams(query).entries()];
}

function validateQueryParameters(connectionString: string): void {
  const pairs = readQueryPairs(connectionString);
  const hostValues: string[] = [];
  const tlsParameterCounts = new Map<string, number>();

  for (const [rawKey, rawValue] of pairs) {
    const key = rawKey.trim().toLowerCase();
    if (key === 'host') {
      hostValues.push(rawValue.trim().toLowerCase());
    }
    if (TLS_OVERRIDE_URL_PARAMETERS.has(key)) {
      tlsParameterCounts.set(key, (tlsParameterCounts.get(key) ?? 0) + 1);
    }
  }

  if (hostValues.length > 1 && new Set(hostValues).size > 1) {
    throw new PostgresConnectionStringError(
      'conflicting_host',
      'PostgreSQL connection string has conflicting duplicate host parameters.',
    );
  }

  if (tlsParameterCounts.size > 0) {
    for (const [key, count] of tlsParameterCounts) {
      if (count > 1) {
        throw new PostgresConnectionStringError(
          'duplicate_tls_parameter',
          `PostgreSQL TLS options in DATABASE_URL are not allowed; duplicate TLS parameter "${key}" was rejected.`,
        );
      }
    }
    throw new PostgresConnectionStringError(
      'tls_parameter_not_allowed',
      'PostgreSQL TLS options in DATABASE_URL are not allowed; remove ssl/sslmode parameters and use DATABASE_SSL_CA_PATH or DATABASE_SSL_CA_CERT.',
    );
  }
}

// Returns the effective hostname that pg will use for this connection string.
// Returns null for an empty or Unix-socket host. Throws on malformed URLs,
// conflicting duplicate host parameters and any TLS override parameter.
export function getPostgresConnectionHost(connectionString: string): string | null {
  const trimmed = (connectionString || '').trim();
  if (!/^postgres(ql)?:\/\//i.test(trimmed)) {
    throw new PostgresConnectionStringError(
      'invalid_url',
      'PostgreSQL connection string must start with postgres:// or postgresql://.',
    );
  }

  validateQueryParameters(trimmed);

  let parsed: { host?: unknown };
  try {
    parsed = parsePgConnectionString(trimmed);
  } catch {
    throw new PostgresConnectionStringError(
      'invalid_url',
      'PostgreSQL connection string could not be parsed.',
    );
  }

  const rawHost = typeof parsed.host === 'string' ? parsed.host.trim() : '';
  if (!rawHost || rawHost.startsWith('/')) return null;
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  return host || null;
}

export function isLoopbackPostgresHost(host: string | null): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}
