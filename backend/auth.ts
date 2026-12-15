import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

export interface AuthPayload {
  email: string;
  jti: string;
  exp: number;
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

function getJwtExpiresIn(): string {
  return envValue('JWT_EXPIRES_IN', '12h') || '12h';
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

// ===== Revoked tokens (for logout) =====

const revokedTokens = new Map<string, number>();

function pruneRevokedTokens(): void {
  const now = Date.now();
  for (const [jti, expMs] of revokedTokens) {
    if (expMs <= now) revokedTokens.delete(jti);
  }
}

export function revokeToken(jti: string, expSeconds: number): void {
  revokedTokens.set(jti, expSeconds * 1000);
  pruneRevokedTokens();
}

export function isTokenRevoked(jti: string): boolean {
  pruneRevokedTokens();
  return revokedTokens.has(jti);
}

// ===== Login rate limiting =====

interface AttemptState {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}

const loginAttempts = new Map<string, AttemptState>();

function getMaxAttempts(): number {
  const raw = Number(envValue('AUTH_LOGIN_MAX_ATTEMPTS', '5'));
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 5;
}

function getWindowMs(): number {
  const raw = Number(envValue('AUTH_LOGIN_WINDOW_MINUTES', '15'));
  const minutes = Number.isFinite(raw) && raw >= 1 ? raw : 15;
  return minutes * 60_000;
}

function loginKeys(ip: string, email: string): string[] {
  const keys = [`ip:${ip}`];
  if (email) keys.push(`email:${email}`);
  return keys;
}

export function getLoginBlock(ip: string, email: string): { blocked: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const windowMs = getWindowMs();
  let retryAfterSeconds = 0;

  for (const key of loginKeys(ip, email)) {
    const state = loginAttempts.get(key);
    if (!state) continue;
    if (state.lockedUntil > now) {
      retryAfterSeconds = Math.max(retryAfterSeconds, Math.ceil((state.lockedUntil - now) / 1000));
    } else if (now - state.windowStart > windowMs) {
      loginAttempts.delete(key);
    }
  }

  return { blocked: retryAfterSeconds > 0, retryAfterSeconds };
}

export function recordLoginFailure(ip: string, email: string): void {
  const now = Date.now();
  const windowMs = getWindowMs();
  const maxAttempts = getMaxAttempts();

  for (const key of loginKeys(ip, email)) {
    let state = loginAttempts.get(key);
    if (!state || now - state.windowStart > windowMs) {
      state = { failures: 0, windowStart: now, lockedUntil: 0 };
    }
    state.failures += 1;
    if (state.failures >= maxAttempts) {
      state.lockedUntil = now + windowMs;
    }
    loginAttempts.set(key, state);
  }

  if (loginAttempts.size > 5000) {
    for (const [key, state] of loginAttempts) {
      if (state.lockedUntil <= now && now - state.windowStart > windowMs) loginAttempts.delete(key);
    }
  }
}

export function clearLoginFailures(ip: string, email: string): void {
  for (const key of loginKeys(ip, email)) loginAttempts.delete(key);
}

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

export function issueAccessToken(email: string): { token: string; expiresInSeconds: number; expiresAt: string } {
  const secret = getJwtSecret();
  if (!secret) throw new Error('JWT_SECRET is not configured');

  const jti = randomUUID();
  const expiresIn = getJwtExpiresIn();
  const options = {
    algorithm: 'HS256',
    expiresIn,
  } as jwt.SignOptions;
  const token = jwt.sign({ sub: email, email, jti }, secret, options);
  const decoded = jwt.decode(token) as { exp?: number } | null;
  const exp = decoded?.exp ?? Math.floor(Date.now() / 1000) + 3600;
  return {
    token,
    expiresInSeconds: Math.max(0, exp - Math.floor(Date.now() / 1000)),
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function verifyAccessToken(token: string): AuthPayload | null {
  const secret = getJwtSecret();
  if (!secret || !token) return null;
  try {
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (typeof payload === 'string' || !payload.exp) return null;
    const email = typeof payload.email === 'string' ? payload.email : typeof payload.sub === 'string' ? payload.sub : '';
    const jti = typeof payload.jti === 'string' ? payload.jti : '';
    if (!email || !jti) return null;
    if (isTokenRevoked(jti)) return null;
    return { email, jti, exp: payload.exp };
  } catch {
    return null;
  }
}

export function extractBearerToken(req: Request): string {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return '';
  return header.slice(7).trim();
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = extractBearerToken(req);
  const payload = token ? verifyAccessToken(token) : null;
  if (!payload) {
    return res.status(401).json({ success: false, error: 'Authentication required' });
  }
  (req as AuthRequest).auth = payload;
  next();
}

export function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}
