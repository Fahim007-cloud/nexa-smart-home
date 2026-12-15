import { getBackendUrls } from './apiConfig';

const TOKEN_KEY = 'nexa_auth_token';
const EMAIL_KEY = 'nexa_auth_email';

export interface AuthState {
  authenticated: boolean;
  email: string | null;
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
const listeners = new Set<() => void>();

function emit(): void {
  state = computeState();
  listeners.forEach((listener) => listener());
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
  try {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(EMAIL_KEY);
  } catch {
    // Storage can be unavailable in private modes
  }
  emit();
}

export async function login(email: string, password: string): Promise<void> {
  const { baseUrl } = getBackendUrls();
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email.trim(), password }),
    });
  } catch {
    throw new Error('Cannot reach the backend. Check that it is running.');
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.token) {
    throw new Error(data?.error || 'Login failed');
  }

  try {
    sessionStorage.setItem(TOKEN_KEY, data.token);
    sessionStorage.setItem(EMAIL_KEY, data.user?.email || email.trim().toLowerCase());
  } catch {
    throw new Error('Browser storage is not available');
  }
  emit();
}

export async function logout(): Promise<void> {
  const { baseUrl } = getBackendUrls();
  const token = readToken();
  if (token) {
    try {
      await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      // Clear the local session even if the backend is unreachable
    }
  }
  clearAuthSession();
}

// Fetch wrapper for protected backend routes. Adds the bearer token and
// clears the session when the token is missing, expired or revoked.
export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const token = readToken();
  const headers = new Headers(init.headers || {});
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const response = await fetch(input, { ...init, headers });
  if (response.status === 401 && token) {
    clearAuthSession();
  }
  return response;
}
