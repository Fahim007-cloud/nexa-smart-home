/**
 * Provider-independent AI client.
 * Works with any OpenAI-compatible /chat/completions endpoint.
 * The API key never leaves the backend.
 */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: any[];
  tool_call_id?: string;
}

export const AI_NOT_CONFIGURED_MESSAGE = 'AI assistant is not configured.';

export type AiErrorCode =
  | 'not_configured'
  | 'auth_failed'
  | 'rate_limited'
  | 'provider_error'
  | 'invalid_response'
  | 'timeout'
  | 'network_error';

const AI_ERROR_MESSAGES: Record<AiErrorCode, string> = {
  not_configured: AI_NOT_CONFIGURED_MESSAGE,
  auth_failed: 'AI service is temporarily unavailable. Please try again later.',
  rate_limited: 'AI service is busy. Please try again shortly.',
  provider_error: 'AI service is temporarily unavailable. Please try again later.',
  invalid_response: 'AI service returned an unreadable response. Please try again later.',
  timeout: 'AI service timed out. Please try again.',
  network_error: 'AI service is temporarily unavailable. Please try again later.',
};

export class AiError extends Error {
  status: number;
  code: AiErrorCode;
  diagnostic: string;

  constructor(code: AiErrorCode, status: number, diagnostic: string) {
    super(AI_ERROR_MESSAGES[code]);
    this.name = 'AiError';
    this.code = code;
    this.status = status;
    this.diagnostic = diagnostic;
  }
}

function firstEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim()) return value.trim();
  }
  return '';
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const name =
    error && typeof error === 'object' && 'name' in error
      ? (error as { name?: unknown }).name
      : '';
  return name === 'AbortError' || name === 'TimeoutError';
}

function safeNetworkErrorCode(error: unknown, fallbackName: string): string {
  const cause =
    error && typeof error === 'object' && 'cause' in error
      ? (error as { cause?: unknown }).cause
      : undefined;
  const causeCode =
    cause && typeof cause === 'object' && 'code' in cause
      ? (cause as { code?: unknown }).code
      : undefined;
  const errorCode =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  const rawCode = causeCode ?? errorCode ?? fallbackName;
  return typeof rawCode === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(rawCode) ? rawCode : 'unknown';
}

export function getAiSettings() {
  const provider = firstEnv('AI_PROVIDER') || 'byteplus';
  const apiKey = firstEnv('AI_API_KEY', 'BYTEPLUS_API_KEY');
  const baseUrl = (
    firstEnv('AI_BASE_URL', 'BYTEPLUS_BASE_URL') || 'https://ark.ap-southeast.bytepluses.com/api/v3'
  ).replace(/\/+$/, '');
  const model = firstEnv('AI_MODEL', 'BYTEPLUS_MODEL');

  return { provider, apiKey, baseUrl, model, configured: Boolean(apiKey && model) };
}

/** Public settings only: never returns the key. */
export function getPublicAiSettings() {
  const { provider, model, configured } = getAiSettings();
  return { provider, model, configured };
}

export async function chatCompletion(
  messages: ChatMessage[],
  tools?: any[],
  options: { temperature?: number; maxTokens?: number; timeoutMs?: number } = {},
): Promise<any> {
  const { apiKey, baseUrl, model, configured } = getAiSettings();
  if (!configured) {
    throw new AiError('not_configured', 503, 'AI provider is not configured');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);

  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: options.temperature ?? 0.3,
    max_tokens: options.maxTokens ?? 700,
  };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const providerStatus = response.status;
      try {
        await response.body?.cancel();
      } catch {}
      if (providerStatus === 401 || providerStatus === 403) {
        throw new AiError(
          'auth_failed',
          502,
          `AI provider rejected credentials (HTTP ${providerStatus})`,
        );
      }
      if (providerStatus === 429) {
        throw new AiError(
          'rate_limited',
          429,
          `AI provider rate limit reached (HTTP ${providerStatus})`,
        );
      }
      throw new AiError('provider_error', 502, `AI provider returned HTTP ${providerStatus}`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error: unknown) {
      if (isAbortError(error, controller.signal)) {
        throw new AiError('timeout', 504, 'AI provider request timed out');
      }
      throw new AiError('invalid_response', 502, 'AI provider returned invalid JSON');
    }
    if (
      !payload ||
      typeof payload !== 'object' ||
      !Array.isArray((payload as { choices?: unknown }).choices) ||
      (payload as { choices: unknown[] }).choices.length === 0
    ) {
      throw new AiError('invalid_response', 502, 'AI provider returned an unexpected response shape');
    }
    return payload;
  } catch (error: unknown) {
    if (error instanceof AiError) throw error;
    const rawName =
      error && typeof error === 'object' && 'name' in error
        ? (error as { name?: unknown }).name
        : '';
    const name = typeof rawName === 'string' ? rawName : '';
    if (isAbortError(error, controller.signal)) {
      throw new AiError('timeout', 504, 'AI provider request timed out');
    }
    throw new AiError(
      'network_error',
      502,
      `AI provider request failed (${safeNetworkErrorCode(error, name)})`,
    );
  } finally {
    clearTimeout(timeout);
  }
}
