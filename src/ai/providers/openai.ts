import { DEFAULT_MODELS, ENV_NAMES } from '../../config/presets';
import {
  AIError,
  type ChatProvider,
  type MessagePart,
  type ProviderMessage,
  type StreamRequest,
  type ToolCall,
} from '../types';
import { httpError, readSSE } from '../sse';
import { proxyRequest } from '../serverProxy';

const URL = 'https://api.openai.com/v1/chat/completions';

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIChunk {
  choices?: {
    delta?: { content?: string | null; tool_calls?: OpenAIToolCallDelta[] };
    finish_reason?: string | null;
  }[];
  error?: { message?: string };
}

type TextOrImage = Extract<MessagePart, { type: 'text' | 'image' }>;

function toContent(parts: TextOrImage[]) {
  if (parts.every((p) => p.type === 'text')) {
    return parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
  }
  return parts.map((p) =>
    p.type === 'text'
      ? { type: 'text', text: p.text }
      : { type: 'image_url', image_url: { url: `data:${p.mimeType};base64,${p.dataBase64}` } },
  );
}

function toOpenAIMessages(messages: ProviderMessage[]) {
  const out: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === 'assistant') {
      const text = m.parts
        .filter((p): p is Extract<MessagePart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('');
      const calls = m.parts.filter(
        (p): p is Extract<MessagePart, { type: 'tool-call' }> => p.type === 'tool-call',
      );
      if (calls.length) {
        out.push({
          role: 'assistant',
          content: text || null,
          tool_calls: calls.map((c) => ({
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          })),
        });
      } else if (text) {
        out.push({ role: 'assistant', content: text });
      }
      continue;
    }
    // user turn: tool results become role:"tool" messages, then any text/image.
    const results = m.parts.filter(
      (p): p is Extract<MessagePart, { type: 'tool-result' }> => p.type === 'tool-result',
    );
    for (const r of results) {
      out.push({
        role: 'tool',
        tool_call_id: r.id,
        content: JSON.stringify(r.result ?? {}),
      });
    }
    const other = m.parts.filter(
      (p): p is TextOrImage => p.type === 'text' || p.type === 'image',
    );
    if (other.length) out.push({ role: 'user', content: toContent(other) });
  }
  return out;
}

export const openaiProvider: ChatProvider = {
  id: 'openai',
  label: 'OpenAI',
  docsUrl: 'https://platform.openai.com/api-keys',
  envName: ENV_NAMES.openai,
  defaultModel: DEFAULT_MODELS.openai,

  async stream(req: StreamRequest, onDelta: (text: string) => void) {
    const messages = [
      ...(req.system ? [{ role: 'system' as const, content: req.system }] : []),
      ...toOpenAIMessages(req.messages),
    ];
    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
    };
    if (typeof req.temperature === 'number') body.temperature = req.temperature;
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }

    const proxy = req.useProxy ? proxyRequest('openai', req.model) : null;
    const res = await fetch(proxy?.url || URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(proxy ? proxy.headers : { Authorization: `Bearer ${req.apiKey}` }),
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) throw await httpError(res);

    let full = '';
    const acc = new Map<number, { id: string; name: string; args: string }>();
    await readSSE(res, (data) => {
      if (data === '[DONE]') return;
      let chunk: OpenAIChunk;
      try {
        chunk = JSON.parse(data) as OpenAIChunk;
      } catch {
        return;
      }
      if (chunk.error?.message) throw new AIError(chunk.error.message);
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) return;
      if (typeof delta.content === 'string' && delta.content) {
        full += delta.content;
        onDelta(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const index = typeof tc.index === 'number' ? tc.index : 0;
          let entry = acc.get(index);
          if (!entry) {
            entry = { id: '', name: '', args: '' };
            acc.set(index, entry);
          }
          if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
          if (tc.function?.arguments) entry.args += tc.function.arguments;
        }
      }
    });

    const toolCalls: ToolCall[] = [];
    for (const [index, entry] of [...acc.entries()].sort((a, b) => a[0] - b[0])) {
      const name = entry.name.trim();
      if (!name) continue;
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(entry.args || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        /* keep empty args */
      }
      toolCalls.push({ id: entry.id || `oai_${index + 1}_${name}`, name, args });
    }

    if (!full && toolCalls.length === 0) {
      throw new AIError('OpenAI returned an empty response. Try again or pick another model.');
    }
    return { text: full, toolCalls };
  },
};
