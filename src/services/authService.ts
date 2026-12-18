import { getBackendUrls } from './apiConfig';

const TOKEN_KEY = 'nexa_auth_token';
const EMAIL_KEY = 'nexa_auth_email';
const TOKEN_CHANGED_EVENT = 'nexa:auth-token-changed';

export interface AuthState {
  authenticated: boolean;
  email: string | null;
}

export interface LoginResult {
  mfaRequired: boolean;
}

export interface MfaStatus {
  enabled: boolean;
  recoveryCodesRemaining: number;
  mfaConfigured: boolean;
}

export interface MfaEnrollmentStart {
  otpauthUrl: string;
  qrCodeDataUrl: string;
  expiresInSeconds: number;
}

function readToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function readEmail(): string | null {
  try {
    return sessionStorage.getItem(EMAIL_KEY);
  } catch {
    return null;
  }
}

function computeState(): AuthState {
  const token = readToken();
  return { authenticated: Boolean(token), email: readEmail() };
}

let state: AuthState = computeState();
let pendingMfaToken: string | null = null;
let sessionGeneration = 0;
let refreshPromise: Promise<boolean> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  state = computeState();
  listeners.forEach((listener) => listener());
}

function notifyTokenChanged(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new Event(TOKEN_CHANGED_EVENT));
    } catch {
      // Event dispatch is best effort; the next API call still uses the new token.
    }
  }
}

function setAuthSession(token: string, email: string): void {
  sessionGeneration += 1;
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem(EMAIL_KEY, email);
  } catch {
    throw new Error('Browser storage is not available');
  }
  emit();
}

export function subscribeAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAuthState(): AuthState {
  return state;
}

export function getAuthToken(): string | null {
  return readToken();
}

export function clearAuthSession(): void {
  sessionGeneration += 1;
  pendingMfaToken = null;
  try {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(EMAIL_KEY);
  } catch {
    // Storage can be unavailable in private modes
  }
  emit();
}

export function clearMfaChallenge(): void {
  pendingMfaToken = null;
}

export async function login(email: string, password: string): Promise<LoginResult> {
  const { baseUrl } = getBackendUrls();
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email: email.trim(), password }),
    });
  } catch {
    throw new Error('Cannot reach the backend. Check that it is running.');
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error || 'Login failed');
  }
  if (data?.mfaRequired && typeof data.mfaToken === 'string') {
    pendingMfaToken = data.mfaToken;
    return { mfaRequired: true };
  }
  if (!data?.token) {
    throw new Error(data?.error || 'Login failed');
  }

  pendingMfaToken = null;
  setAuthSession(data.token, data.user?.email || email.trim().toLowerCase());
  return { mfaRequired: false };
}

export async function verifyMfaCode(code: string): Promise<void> {
  if (!pendingMfaToken) {
    throw new Error('Sign in again to continue.');
  }
  const { baseUrl } = getBackendUrls();
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ mfaToken: pendingMfaToken, code: code.trim() }),
    });
  } catch {
    throw new Error('Cannot reach the backend. Check that it is running.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.token) {
    const message = data?.error || 'Verification failed';
    if (
      response.status === 429 ||
      response.status === 400 ||
      /sign in again/i.test(String(message))
    ) {
      pendingMfaToken = null;
    }
    throw new Error(message);
  }
  pendingMfaToken = null;
  setAuthSession(data.token, data.user?.email || readEmail() || '');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function performRefresh(): Promise<boolean> {
  const generation = sessionGeneration;
  const { baseUrl } = getBackendUrls();
  const attempt = async (retriesLeft: number): Promise<Response | null> => {
    try {
      const response = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });
      if (response.status === 409 && retriesLeft > 0) {
        await delay(250);
        return attempt(retriesLeft - 1);
      }
      return response;
    } catch {
      return null;
    }
  };

  const response = await attempt(2);
  if (!response) return false;
  const data = await response.json().catch(() => ({}));
  if (response.ok && data?.token) {
    if (generation !== sessionGeneration) {
      return false;
    }
    try {
      setAuthSession(data.token, data.user?.email || readEmail() || '');
    } catch {
      return false;
    }
    return true;
  }
  if ((response.status === 401 || response.status === 403) && generation === sessionGeneration) {
    clearAuthSession();
  }
  return false;
}

// Single-flight refresh: every caller in this tab waits for the same request.
export function refreshAccessToken(): Promise<boolean> {
  if (!refreshPromise) {
    const pending = performRefresh().finally(() => {
      if (refreshPromise === pending) refreshPromise = null;
    });
    refreshPromise = pending;
  }
  return refreshPromise;
}

export async function logout(): Promise<void> {
  const { baseUrl } = getBackendUrls();
  const token = readToken();
  try {
    await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'include',
    });
  } catch {
    // Clear the local session even if the backend is unreachable
  }
  clearAuthSession();
}

// Fetch wrapper for protected backend routes. Adds the bearer token, retries
// once after an automatic refresh when the access token expired, and clears the
// session when the session is missing, revoked or cannot be refreshed.
export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const requestWithToken = async (token: string | null): Promise<Response> => {
    const headers = new Headers(init.headers || {});
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return fetch(input, {
      ...init,
      headers,
      credentials: init.credentials ?? 'include',
    });
  };

  const token = readToken();
  const response = await requestWithToken(token);
  if (response.status === 401 && token) {
    const reason = response.headers.get('x-auth-reason') || '';
    if (reason === 'expired') {
      const refreshed = await refreshAccessToken();
      const newToken = readToken();
      if (refreshed && newToken) {
        const retried = await requestWithToken(newToken);
        if (retried.status === 401) clearAuthSession();
        return retried;
      }
    }
    clearAuthSession();
  }
  return response;
}

async function expectJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : 'Request failed');
  }
  return data as T;
}

export async function getMfaStatus(): Promise<MfaStatus> {
  const { baseUrl } = getBackendUrls();
  const response = await authFetch(`${baseUrl}/api/auth/mfa/status`, { method: 'GET' });
  const data = await expectJson<Partial<MfaStatus>>(response);
  return {
    enabled: Boolean(data.enabled),
    recoveryCodesRemaining: Number(data.recoveryCodesRemaining) || 0,
    mfaConfigured: Boolean(data.mfaConfigured),
  };
}

export async function startMfaEnrollment(): Promise<MfaEnrollmentStart> {
  const { baseUrl } = getBackendUrls();
  const response = await authFetch(`${baseUrl}/api/auth/mfa/enroll/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return expectJson<MfaEnrollmentStart>(response);
}

export async function confirmMfaEnrollment(code: string): Promise<{ recoveryCodes: string[] }> {
  const { baseUrl } = getBackendUrls();
  const response = await authFetch(`${baseUrl}/api/auth/mfa/enroll/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.trim() }),
  });
  const data = await expectJson<{
    token?: string;
    recoveryCodes?: string[];
    user?: { email?: string };
  }>(response);
  if (typeof data.token === 'string') {
    pendingMfaToken = null;
    setAuthSession(data.token, data.user?.email || readEmail() || '');
    notifyTokenChanged();
  }
  return {
    recoveryCodes: Array.isArray(data.recoveryCodes)
      ? data.recoveryCodes.filter((value): value is string => typeof value === 'string')
      : [],
  };
}

export async function disableMfa(password: string, code: string): Promise<void> {
  const { baseUrl } = getBackendUrls();
  const response = await authFetch(`${baseUrl}/api/auth/mfa/disable`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password, code: code.trim() }),
  });
  const data = await expectJson<{ token?: string; user?: { email?: string } }>(response);
  if (typeof data.token === 'string') {
    pendingMfaToken = null;
    setAuthSession(data.token, data.user?.email || readEmail() || '');
    notifyTokenChanged();
  }
}
