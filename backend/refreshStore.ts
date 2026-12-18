import { randomBytes, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { withRedis } from './redis.js';
import { getSecurityKeyPrefix, hashSecurityKey } from './securityStore.js';

// Stage 5 refresh-token rotation and revocable token families.
// Only SHA-256 hashes of refresh tokens are stored in Redis. The raw token is
// sent only in an HttpOnly cookie and is never logged or returned in JSON.
// Every successful refresh atomically consumes the old token and creates a new
// one in the same family. Reusing an old token revokes the whole family.

export const REFRESH_COOKIE_NAME = 'nexa_refresh_token';
const REFRESH_COOKIE_PATH = '/api/auth';
const REFRESH_LOCK_TTL_MS = 5_000;
const MAX_REFRESH_TOKEN_LENGTH = 256;

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
  const rawText = (process.env[name] || '').trim();
  if (!rawText) return fallback;
  const raw = Number(rawText);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

export function getRefreshTokenTtlMs(): number {
  return readEnvInt('AUTH_REFRESH_TOKEN_TTL_DAYS', 7, 1, 90) * 24 * 60 * 60_000;
}

function refreshKey(hash: string): string {
  return `${getSecurityKeyPrefix()}refresh:${hash}`;
}

function usedKey(hash: string): string {
  return `${getSecurityKeyPrefix()}refresh-used:${hash}`;
}

function familyKey(familyId: string): string {
  return `${getSecurityKeyPrefix()}refresh-family:${hashSecurityKey(familyId)}`;
}

function lockKey(hash: string): string {
  return `${getSecurityKeyPrefix()}refresh-lock:${hash}`;
}

function tokenHash(token: string): string {
  return hashSecurityKey(token);
}

export interface RefreshSession {
  token: string;
  familyId: string;
  email: string;
  expiresAt: number;
  mfaVerified: boolean;
  mfaEpoch: number;
}

export type RefreshRotationResult =
  | {
      status: 'ok';
      token: string;
      familyId: string;
      email: string;
      expiresAt: number;
      mfaVerified: boolean;
      mfaEpoch: number;
    }
  | { status: 'reused'; familyId: string; email: string }
  | { status: 'invalid' | 'expired' | 'revoked' | 'mfa_changed' | 'in_progress' };

const CREATE_SESSION_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 'OK'
`;

export async function issueRefreshSession(
  email: string,
  options: { mfaVerified: boolean; mfaEpoch: number },
): Promise<RefreshSession> {
  const normalizedEmail = email.trim().toLowerCase();
  const token = randomBytes(48).toString('base64url');
  const hash = tokenHash(token);
  const familyId = randomUUID();
  const now = Date.now();
  const ttlMs = getRefreshTokenTtlMs();
  const expiresAt = now + ttlMs;
  const emailHash = hashSecurityKey(normalizedEmail);

  const record = JSON.stringify({
    familyId,
    email: normalizedEmail,
    emailHash,
    createdAt: now,
    expiresAt,
    mfaVerified: options.mfaVerified,
    mfaEpoch: options.mfaEpoch,
  });
  const family = JSON.stringify({
    status: 'active',
    email: normalizedEmail,
    emailHash,
    createdAt: now,
    expiresAt,
    currentHash: hash,
    mfaVerified: options.mfaVerified,
    mfaEpoch: options.mfaEpoch,
  });

  await withRedis((redis) =>
    redis.eval(
      CREATE_SESSION_SCRIPT,
      2,
      refreshKey(hash),
      familyKey(familyId),
      record,
      family,
      String(ttlMs),
    ),
  );

  return {
    token,
    familyId,
    email: normalizedEmail,
    expiresAt,
    mfaVerified: options.mfaVerified,
    mfaEpoch: options.mfaEpoch,
  };
}

const ROTATE_SCRIPT = `
local now = tonumber(ARGV[3])
local oldHash = ARGV[1]
local newHash = ARGV[2]
local refreshPrefix = ARGV[4]
local epochPrefix = ARGV[5]
local raw = redis.call('GET', KEYS[1])
if raw then
  local rec = cjson.decode(raw)
  local fid = rec['familyId']
  local famRaw = redis.call('GET', KEYS[3])
  if not famRaw then
    redis.call('DEL', KEYS[1])
    return cjson.encode({status='revoked'})
  end
  local fam = cjson.decode(famRaw)
  if fam['status'] ~= 'active' then
    redis.call('DEL', KEYS[1])
    return cjson.encode({status='revoked'})
  end
  local expiresAt = tonumber(rec['expiresAt'])
  if now >= expiresAt then
    redis.call('DEL', KEYS[1])
    return cjson.encode({status='expired'})
  end
  local ttl = math.max(1000, expiresAt - now)
  if fam['currentHash'] ~= oldHash then
    if fam['currentHash'] and fam['currentHash'] ~= '' then
      redis.call('DEL', refreshPrefix .. fam['currentHash'])
    end
    fam['status'] = 'revoked'
    fam['revokedAt'] = now
    fam['currentHash'] = ''
    redis.call('SET', KEYS[3], cjson.encode(fam), 'PX', ttl)
    redis.call('DEL', KEYS[1])
    return cjson.encode({status='reused', familyId=fid, email=fam['email'] or rec['email'] or ''})
  end
  local epochRaw = redis.call('GET', epochPrefix .. (fam['emailHash'] or rec['emailHash'] or ''))
  local currentEpoch = tonumber(epochRaw or '0') or 0
  local recEpoch = tonumber(rec['mfaEpoch'] or 0) or 0
  if recEpoch ~= currentEpoch then
    if fam['currentHash'] and fam['currentHash'] ~= '' then
      redis.call('DEL', refreshPrefix .. fam['currentHash'])
    end
    fam['status'] = 'revoked'
    fam['revokedAt'] = now
    fam['currentHash'] = ''
    redis.call('SET', KEYS[3], cjson.encode(fam), 'PX', ttl)
    redis.call('DEL', KEYS[1])
    return cjson.encode({status='mfa_changed'})
  end
  redis.call('DEL', KEYS[1])
  redis.call('SET', KEYS[2], fid, 'PX', ttl)
  local newRec = {
    familyId = fid,
    email = rec['email'],
    emailHash = rec['emailHash'],
    createdAt = rec['createdAt'],
    expiresAt = expiresAt,
    mfaVerified = rec['mfaVerified'],
    mfaEpoch = rec['mfaEpoch'],
  }
  redis.call('SET', KEYS[4], cjson.encode(newRec), 'PX', ttl)
  fam['currentHash'] = newHash
  redis.call('SET', KEYS[3], cjson.encode(fam), 'PX', ttl)
  return cjson.encode({status='ok', familyId=fid, email=rec['email'], expiresAt=expiresAt, mfaVerified=rec['mfaVerified'], mfaEpoch=rec['mfaEpoch']})
else
  if redis.call('EXISTS', KEYS[2]) == 1 then
    local fid = redis.call('GET', KEYS[2])
    local famRaw = redis.call('GET', KEYS[3])
    local email = ''
    if famRaw then
      local fam = cjson.decode(famRaw)
      email = fam['email'] or ''
      local exp = tonumber(fam['expiresAt'] or now) or now
      local ttl = math.max(1000, exp - now)
      if fam['currentHash'] and fam['currentHash'] ~= '' then
        redis.call('DEL', refreshPrefix .. fam['currentHash'])
      end
      fam['status'] = 'revoked'
      fam['revokedAt'] = now
      fam['currentHash'] = ''
      redis.call('SET', KEYS[3], cjson.encode(fam), 'PX', ttl)
    end
    return cjson.encode({status='reused', familyId=fid, email=email})
  end
  return cjson.encode({status='invalid'})
end
`;

const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

function parseRotationResult(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function familyIdFromRawRecord(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return typeof parsed.familyId === 'string' ? parsed.familyId : '';
  } catch {
    return '';
  }
}

export interface RefreshRotationOutcome {
  result: RefreshRotationResult;
  release: () => Promise<void>;
}

// The caller holds the returned lock until its response is sent. This makes a
// concurrent duplicate request see 409 in_progress instead of treating an
// overlapping refresh as token theft. A later replay after the response sees
// the used marker and revokes the whole family.
export async function rotateRefreshToken(token: string): Promise<RefreshRotationOutcome> {
  const noopRelease = async (): Promise<void> => {};
  if (!token || token.length > MAX_REFRESH_TOKEN_LENGTH) {
    return { result: { status: 'invalid' }, release: noopRelease };
  }
  const oldHash = tokenHash(token);
  const lockValue = randomBytes(16).toString('hex');
  const acquired = await withRedis((redis) =>
    redis.set(lockKey(oldHash), lockValue, 'PX', REFRESH_LOCK_TTL_MS, 'NX'),
  );
  if (acquired !== 'OK') {
    return { result: { status: 'in_progress' }, release: noopRelease };
  }

  const release = async (): Promise<void> => {
    try {
      await withRedis((redis) => redis.eval(RELEASE_LOCK_SCRIPT, 1, lockKey(oldHash), lockValue));
    } catch {
      // The lock expires on its own if Redis is unavailable during release.
    }
  };

  try {
    const newToken = randomBytes(48).toString('base64url');
    const newHash = tokenHash(newToken);
    const prefix = getSecurityKeyPrefix();

    // Resolve the family key from the current record (or the reuse marker).
    // The rotation Lua script still re-reads and verifies everything atomically.
    const lookup = await withRedis(async (redis) => {
      const oldRaw = await redis.get(refreshKey(oldHash));
      if (oldRaw) {
        const fid = familyIdFromRawRecord(oldRaw);
        return { fid, exists: true };
      }
      const usedRaw = await redis.get(usedKey(oldHash));
      return { fid: usedRaw || '', exists: false };
    });
    if (lookup.exists && !lookup.fid) {
      await release();
      return { result: { status: 'invalid' }, release: noopRelease };
    }
    const famKey = lookup.fid ? familyKey(lookup.fid) : `${getSecurityKeyPrefix()}refresh-family:__none__`;

    const raw = await withRedis((redis) =>
      redis.eval(
        ROTATE_SCRIPT,
        4,
        refreshKey(oldHash),
        usedKey(oldHash),
        famKey,
        refreshKey(newHash),
        oldHash,
        newHash,
        String(Date.now()),
        `${prefix}refresh:`,
        `${prefix}mfa:epoch:`,
      ),
    );
    const parsed = parseRotationResult(raw);
    if (!parsed) return { result: { status: 'invalid' }, release };
    const status = parsed.status;
    if (status === 'ok') {
      return {
        release,
        result: {
          status: 'ok',
          token: newToken,
          familyId: String(parsed.familyId || ''),
          email: String(parsed.email || ''),
          expiresAt: Number(parsed.expiresAt) || 0,
          mfaVerified: parsed.mfaVerified === true,
          mfaEpoch: Number(parsed.mfaEpoch) || 0,
        },
      };
    }
    if (status === 'reused') {
      return {
        release,
        result: {
          status: 'reused',
          familyId: String(parsed.familyId || ''),
          email: String(parsed.email || ''),
        },
      };
    }
    if (
      status === 'expired' ||
      status === 'revoked' ||
      status === 'mfa_changed' ||
      status === 'in_progress'
    ) {
      return { result: { status }, release };
    }
    return { result: { status: 'invalid' }, release };
  } catch (error) {
    await release();
    throw error;
  }
}

const REVOKE_TOKEN_SCRIPT = `
local now = tonumber(ARGV[1])
local refreshPrefix = ARGV[2]
local raw = redis.call('GET', KEYS[1])
local fid = nil
if raw then
  local rec = cjson.decode(raw)
  fid = rec['familyId']
  redis.call('DEL', KEYS[1])
else
  if redis.call('EXISTS', KEYS[2]) == 1 then
    fid = redis.call('GET', KEYS[2])
  end
end
if not fid then
  return cjson.encode({status='invalid'})
end
local famRaw = redis.call('GET', KEYS[3])
local email = ''
if famRaw then
  local fam = cjson.decode(famRaw)
  email = fam['email'] or ''
  local exp = tonumber(fam['expiresAt'] or now) or now
  local ttl = math.max(1000, exp - now)
  if fam['currentHash'] and fam['currentHash'] ~= '' then
    redis.call('DEL', refreshPrefix .. fam['currentHash'])
  end
  fam['status'] = 'revoked'
  fam['revokedAt'] = now
  fam['currentHash'] = ''
  redis.call('SET', KEYS[3], cjson.encode(fam), 'PX', ttl)
end
return cjson.encode({status='revoked', familyId=fid, email=email})
`;

const REVOKE_FAMILY_SCRIPT = `
local now = tonumber(ARGV[1])
local refreshPrefix = ARGV[2]
local famRaw = redis.call('GET', KEYS[1])
if not famRaw then
  return cjson.encode({status='invalid'})
end
local fam = cjson.decode(famRaw)
local email = fam['email'] or ''
local exp = tonumber(fam['expiresAt'] or now) or now
local ttl = math.max(1000, exp - now)
if fam['currentHash'] and fam['currentHash'] ~= '' then
  redis.call('DEL', refreshPrefix .. fam['currentHash'])
end
fam['status'] = 'revoked'
fam['revokedAt'] = now
fam['currentHash'] = ''
redis.call('SET', KEYS[1], cjson.encode(fam), 'PX', ttl)
return cjson.encode({status='revoked', email=email})
`;

export interface RefreshRevokeResult {
  revoked: boolean;
  familyId?: string;
  email?: string;
}

export async function revokeRefreshToken(token: string): Promise<RefreshRevokeResult> {
  if (!token || token.length > MAX_REFRESH_TOKEN_LENGTH) return { revoked: false };
  const hash = tokenHash(token);
  const prefix = getSecurityKeyPrefix();
  const lookup = await withRedis(async (redis) => {
    const oldRaw = await redis.get(refreshKey(hash));
    if (oldRaw) return familyIdFromRawRecord(oldRaw);
    const usedRaw = await redis.get(usedKey(hash));
    return usedRaw || '';
  });
  if (!lookup) return { revoked: false };
  const raw = await withRedis((redis) =>
    redis.eval(
      REVOKE_TOKEN_SCRIPT,
      3,
      refreshKey(hash),
      usedKey(hash),
      familyKey(lookup),
      String(Date.now()),
      `${prefix}refresh:`,
    ),
  );
  const parsed = parseRotationResult(raw);
  if (!parsed || parsed.status !== 'revoked') return { revoked: false };
  return {
    revoked: true,
    ...(typeof parsed.familyId === 'string' && parsed.familyId ? { familyId: parsed.familyId } : {}),
    ...(typeof parsed.email === 'string' && parsed.email ? { email: parsed.email } : {}),
  };
}

const REVOKE_FAMILY_BY_ID_SCRIPT = REVOKE_FAMILY_SCRIPT;

export async function revokeRefreshFamilyById(familyId: string): Promise<RefreshRevokeResult> {
  if (!familyId) return { revoked: false };
  const prefix = getSecurityKeyPrefix();
  const raw = await withRedis((redis) =>
    redis.eval(
      REVOKE_FAMILY_BY_ID_SCRIPT,
      1,
      familyKey(familyId),
      String(Date.now()),
      `${prefix}refresh:`,
    ),
  );
  const parsed = parseRotationResult(raw);
  if (!parsed || parsed.status !== 'revoked') return { revoked: false };
  return {
    revoked: true,
    familyId,
    ...(typeof parsed.email === 'string' && parsed.email ? { email: parsed.email } : {}),
  };
}

export async function isRefreshFamilyActive(familyId: string): Promise<boolean> {
  if (!familyId) return false;
  const raw = await withRedis((redis) => redis.get(familyKey(familyId)));
  if (!raw) return false;
  try {
    const fam = JSON.parse(raw) as Record<string, unknown>;
    return (
      fam.status === 'active' &&
      typeof fam.expiresAt === 'number' &&
      fam.expiresAt > Date.now()
    );
  } catch {
    return false;
  }
}

export async function checkAccessSessionState(
  jti: string,
  fid: string | undefined,
  email: string,
  tokenMfaEpoch: number,
): Promise<'ok' | 'revoked'> {
  const prefix = getSecurityKeyPrefix();
  const revokedKey = `${prefix}revoked:${hashSecurityKey(jti)}`;
  const famKey = fid ? familyKey(fid) : '';
  const epochKey = `${prefix}mfa:epoch:${hashSecurityKey(email.trim().toLowerCase())}`;
  return withRedis(async (redis) => {
    const [revoked, famRaw, epochRaw] = await Promise.all([
      redis.exists(revokedKey),
      fid ? redis.get(famKey) : Promise.resolve(null),
      redis.get(epochKey),
    ]);
    if (revoked === 1) return 'revoked';
    if (fid) {
      if (!famRaw) return 'revoked';
      try {
        const fam = JSON.parse(famRaw) as Record<string, unknown>;
        if (fam.status !== 'active' || typeof fam.expiresAt !== 'number' || fam.expiresAt <= Date.now()) {
          return 'revoked';
        }
      } catch {
        return 'revoked';
      }
    }
    const currentEpoch = epochRaw === null ? 0 : Number(epochRaw);
    if (!Number.isFinite(currentEpoch) || currentEpoch !== tokenMfaEpoch) return 'revoked';
    return 'ok';
  });
}

// ===== Cookie helpers =====

function refreshCookieSettings(): {
  httpOnly: true;
  secure: boolean;
  sameSite: 'lax' | 'strict' | 'none';
  path: string;
} {
  const secureEnv = (process.env.AUTH_REFRESH_COOKIE_SECURE || '').trim().toLowerCase();
  const secureDefault = process.env.NODE_ENV === 'production';
  const secure = secureEnv ? secureEnv === 'true' : secureDefault;
  const sameSiteRaw = (process.env.AUTH_REFRESH_COOKIE_SAMESITE || 'lax').trim().toLowerCase();
  const sameSite: 'lax' | 'strict' | 'none' =
    sameSiteRaw === 'strict' || sameSiteRaw === 'none' ? sameSiteRaw : 'lax';
  return {
    httpOnly: true,
    secure: sameSite === 'none' ? true : secure,
    sameSite,
    path: REFRESH_COOKIE_PATH,
  };
}

export function readRefreshTokenFromRequest(req: Request): string {
  const header = req.headers.cookie;
  if (!header) return '';
  const parts = header.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    const index = trimmed.indexOf('=');
    if (index <= 0) continue;
    const name = trimmed.slice(0, index).trim();
    if (name !== REFRESH_COOKIE_NAME) continue;
    let value = trimmed.slice(index + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the raw value; it will fail the token format check.
    }
    if (value.length > MAX_REFRESH_TOKEN_LENGTH) return '';
    return value;
  }
  return '';
}

export function setRefreshCookie(res: Response, token: string, expiresAt: number): void {
  const maxAge = Math.max(0, expiresAt - Date.now());
  res.cookie(REFRESH_COOKIE_NAME, token, { ...refreshCookieSettings(), maxAge });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieSettings());
}
