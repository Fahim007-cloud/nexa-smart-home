import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { isSecurityStoreError } from './redis.js';
import { recordAuditEvent } from './auditLog.js';
import { checkAccessSessionState } from './refreshStore.js';

export interface AuthPayload {
  email: string;
  jti: string;
  exp: number;
  fid?: string;
  mfaVerified?: boolean;
  mfaEpoch?: number;
}

export interface AuthRequest extends Request {
  auth?: AuthPayload;
}

function envValue(name: string, fallback = ''): string {
  return (process.env[name] || fallback).trim();
}

export function getJwtSecret(): string {
  return envValue('JWT_SECRET');
}

const DEFAULT_ACCESS_TOKEN_SECONDS = 300;
export const MAX_ACCESS_TOKEN_SECONDS = 600;

function parseDurationSeconds(raw: string): number | null {
  const match = /^(\d+)\s*([smhd])?$/i.exec(raw.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] || 's').toLowerCase();
  const multiplier = unit === 'm' ? 60 : unit === 'h' ? 3600 : unit === 'd' ? 86400 : 1;
  return amount * multiplier;
}

// Stage 5: short-lived access tokens. The default is 5 minutes and any larger
// configured value is capped at 10 minutes. Very small values remain possible
// for local expiry tests.
export function getJwtExpiresInSeconds(): number {
  const parsed = parseDurationSeconds(envValue('JWT_EXPIRES_IN', '5m') || '5m');
  if (parsed === null) return DEFAULT_ACCESS_TOKEN_SECONDS;
  return Math.min(MAX_ACCESS_TOKEN_SECONDS, Math.max(1, parsed));
}

function getJwtIssuer(): string {
  return envValue('JWT_ISSUER', 'nexa-smart-home-backend') || 'nexa-smart-home-backend';
}

function getJwtAudience(): string {
  return envValue('JWT_AUDIENCE', 'nexa-smart-home') || 'nexa-smart-home';
}

function requireIssuerAudience(): boolean {
  return envValue('JWT_REQUIRE_ISSUER_AUDIENCE', '').toLowerCase() === 'true';
}

export function getAdminEmail(): string {
  return envValue('AUTH_ADMIN_EMAIL').toLowerCase();
}

function getAdminPasswordHash(): string {
  return envValue('AUTH_ADMIN_PASSWORD_HASH');
}

export function isAuthConfigured(): boolean {
  return Boolean(getJwtSecret() && getAdminEmail() && getAdminPasswordHash());
}

// ===== Redis-backed security state =====
// Token revocation and login attempt tracking are stored in Redis so they are
// shared across backend instances and survive restarts. Failures throw
// SecurityStoreUnavailableError; callers must fail closed (never fall back to
// process memory).

export {
  clearLoginFailures,
  getLoginBlock,
  isTokenRevoked,
  recordLoginFailure,
  revokeToken,
} from './securityStore.js';

// ===== Password check and JWT =====

export async function verifyCredentials(email: string, password: string): Promise<boolean> {
  const adminEmail = getAdminEmail();
  const passwordHash = getAdminPasswordHash();
  if (!adminEmail || !passwordHash) return false;

  const candidateEmail = email.trim().toLowerCase();
  const emailMatches =
    candidateEmail.length === adminEmail.length &&
    timingSafeEqual(Buffer.from(candidateEmail), Buffer.from(adminEmail));

  // Always run bcrypt.compare so response time does not reveal a wrong email.
  let passwordMatches = false;
  try {
    passwordMatches = await bcrypt.compare(password, passwordHash);
  } catch {
    passwordMatches = false;
  }

  return emailMatches && passwordMatches;
}

export function issueAccessToken(
  email: string,
  options: { fid?: string; mfaVerified?: boolean; mfaEpoch?: number } = {},
): {
  token: string;
  expiresInSeconds: number;
  expiresAt: string;
  jti: string;
} {
  const secret = getJwtSecret();
  if (!secret) throw new Error('JWT_SECRET is not configured');

  const jti = randomUUID();
  const expiresInSeconds = getJwtExpiresInSeconds();
  const claims: Record<string, unknown> = {
    sub: email,
    email,
    jti,
    iss: getJwtIssuer(),
    aud: getJwtAudience(),
    me: options.mfaEpoch ?? 0,
  };
  if (options.fid) claims.fid = options.fid;
  claims.amr = options.mfaVerified ? ['pwd', 'mfa'] : ['pwd'];
  const token = jwt.sign(claims, secret, {
    algorithm: 'HS256',
    expiresIn: expiresInSeconds,
  } as jwt.SignOptions);
  const decoded = jwt.decode(token) as { exp?: number } | null;
  const exp = decoded?.exp ?? Math.floor(Date.now() / 1000) + expiresInSeconds;
  return {
    token,
    expiresInSeconds: Math.max(0, exp - Math.floor(Date.now() / 1000)),
    expiresAt: new Date(exp * 1000).toISOString(),
    jti,
  };
}

export type TokenFailureReason = 'missing' | 'invalid' | 'expired' | 'revoked';

export type TokenVerificationResult =
  | { ok: true; payload: AuthPayload }
  | { ok: false; reason: TokenFailureReason; email?: string; jti?: string; exp?: number };

export async function verifyAccessTokenDetailed(token: string): Promise<TokenVerificationResult> {
  if (!token) return { ok: false, reason: 'missing' };
  const secret = getJwtSecret();
  if (!secret) return { ok: false, reason: 'invalid' };

  let payload: string | jwt.JwtPayload;
  try {
    payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    return { ok: false, reason: name === 'TokenExpiredError' ? 'expired' : 'invalid' };
  }
  if (typeof payload === 'string' || typeof payload.exp !== 'number') {
    return { ok: false, reason: 'invalid' };
  }
  if (typeof payload.sub !== 'string' || !payload.sub) return { ok: false, reason: 'invalid' };
  const email = typeof payload.email === 'string' && payload.email ? payload.email : payload.sub;
  const jti = typeof payload.jti === 'string' ? payload.jti : '';
  if (!email || !jti) return { ok: false, reason: 'invalid' };

  // Issuer/audience claims are checked when present. New tokens always include
  // them; JWT_REQUIRE_ISSUER_AUDIENCE=true rejects legacy tokens without them.
  if (payload.iss !== undefined) {
    if (typeof payload.iss !== 'string' || payload.iss !== getJwtIssuer()) {
      return { ok: false, reason: 'invalid' };
    }
  } else if (requireIssuerAudience()) {
    return { ok: false, reason: 'invalid' };
  }
  if (payload.aud !== undefined) {
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(getJwtAudience())) return { ok: false, reason: 'invalid' };
  } else if (requireIssuerAudience()) {
    return { ok: false, reason: 'invalid' };
  }

  const fid = typeof payload.fid === 'string' && payload.fid ? payload.fid : undefined;
  const mfaEpochRaw = payload.me;
  const mfaEpoch = mfaEpochRaw === undefined ? 0 : Number(mfaEpochRaw);
  if (!Number.isFinite(mfaEpoch) || mfaEpoch < 0) return { ok: false, reason: 'invalid' };
  const mfaVerified = Array.isArray(payload.amr) && payload.amr.includes('mfa');

  // One Redis check verifies JTI revocation, refresh-family revocation and the
  // MFA epoch. Redis failures propagate as SecurityStoreUnavailableError so the
  // request fails closed with 503 instead of being treated as a valid session.
  const sessionState = await checkAccessSessionState(jti, fid, email, mfaEpoch);
  if (sessionState !== 'ok') {
    return { ok: false, reason: 'revoked', email, jti, exp: payload.exp };
  }
  return {
    ok: true,
    payload: {
      email,
      jti,
      exp: payload.exp,
      ...(fid ? { fid } : {}),
      ...(mfaVerified ? { mfaVerified: true } : {}),
      mfaEpoch,
    },
  };
}

export async function verifyAccessToken(token: string): Promise<AuthPayload | null> {
  const result = await verifyAccessTokenDetailed(token);
  return result.ok ? result.payload : null;
}

export function extractBearerToken(req: Request): string {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return '';
  return header.slice(7).trim();
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const token = extractBearerToken(req);
    const detail = await verifyAccessTokenDetailed(token);
    if (!detail.ok) {
      await recordAuditEvent({
        eventType: detail.reason === 'revoked' ? 'auth.token.revoked' : 'auth.token.invalid',
        action: 'auth.authenticate',
        result: 'FAILURE',
        req,
        actor: detail.email,
        sessionJti: detail.jti,
        metadata: {
          reason: detail.reason,
          method: req.method,
          path: req.path,
        },
      });
      // Header lets the frontend distinguish an expired access token (refresh
      // and retry) from a revoked/invalid session (clear state).
      res.setHeader('X-Auth-Reason', detail.reason);
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    (req as AuthRequest).auth = detail.payload;
    next();
  } catch (error) {
    if (isSecurityStoreError(error)) {
      return res.status(503).json({ success: false, error: 'Security service unavailable' });
    }
    next(error);
  }
}

export function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}
