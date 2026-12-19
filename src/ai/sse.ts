import { AIError } from './types';

function flushBlock(block: string, onData: (data: string) => void): void {
  const data = block
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
  if (data) onData(data);
}

/**
 * Reads a Server-Sent Events stream and invokes `onData` with each event's
 * data payload (multi-line data joined with newlines). Works with OpenAI,
 * Anthropic and Gemini SSE formats.
 */
export async function readSSE(res: Response, onData: (data: string) => void): Promise<void> {
  if (!res.body) throw new AIError('Streaming is not supported in this browser.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
      let i: number;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        flushBlock(buf.slice(0, i), onData);
        buf = buf.slice(i + 2);
      }
    }
    buf = (buf + decoder.decode()).replace(/\r\n/g, '\n');
    if (buf.trim()) flushBlock(buf, onData);
  } finally {
    reader.releaseLock();
  }
}

/** Builds a readable AIError from a non-OK fetch response. */
export async function httpError(res: Response): Promise<AIError> {
  const text = await res.text().catch(() => '');
  let detail = text;
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string') detail = parsed.error;
    else if (parsed.error?.message) detail = parsed.error.message;
    else if (parsed.message) detail = parsed.message;
  } catch {
    /* keep raw text */
  }
  detail = (detail || '').replace(/\s+/g, ' ').trim().slice(0, 280);
  const prefix =
    res.status === 401 || res.status === 403
      ? 'Authentication failed'
      : res.status === 404
        ? 'Model or endpoint not found'
        : res.status === 429
          ? 'Rate limited'
          : res.status >= 500
            ? 'Provider unavailable'
            : `Request failed (${res.status})`;
  return new AIError(detail ? `${prefix}: ${detail}` : prefix, res.status);
}
