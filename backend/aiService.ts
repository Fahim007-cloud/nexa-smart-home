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

export class AiError extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.status = status;
  }
}

function firstEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim()) return value.trim();
  }
  return '';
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
    throw new AiError(
      'AI provider is not configured. Set AI_API_KEY and AI_MODEL in backend/.env.',
      503,
    );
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
      const text = (await response.text()).slice(0, 300);
      if (response.status === 401 || response.status === 403) {
        throw new AiError('AI provider rejected the API key', 502);
      }
      if (response.status === 429) {
        throw new AiError('AI provider rate limit reached. Try again shortly.', 429);
      }
      throw new AiError(`AI provider error (HTTP ${response.status}): ${text}`, 502);
    }

    return await response.json();
  } catch (error: any) {
    if (error instanceof AiError) throw error;
    if (error?.name === 'AbortError') throw new AiError('AI provider timed out', 504);
    throw new AiError(`Could not reach the AI provider: ${error?.message || 'unknown error'}`, 502);
  } finally {
    clearTimeout(timeout);
  }
}

// Simple in-memory sliding-window rate limiter (per key, e.g. IP + route)
const buckets = new Map<string, number[]>();

export function checkRateLimit(key: string, limit: number, windowMs = 60_000) {
  const now = Date.now();
  const recent = (buckets.get(key) || []).filter((time) => now - time < windowMs);
  if (recent.length >= limit) {
    return { ok: false, retryAfterSeconds: Math.ceil((windowMs - (now - (recent[0] ?? now))) / 1000) };
  }
  recent.push(now);
  buckets.set(key, recent);
  if (buckets.size > 500) {
    for (const [entryKey, times] of buckets) {
      if (times.every((time) => now - time >= windowMs)) buckets.delete(entryKey);
    }
  }
  return { ok: true, retryAfterSeconds: 0 };
}
