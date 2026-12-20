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

const URL = 'https://api.anthropic.com/v1/messages';

interface AnthropicEvent {
  type?: string;
  index?: number;
  content_block?: { type?: string; id?: string; name?: string; text?: string };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
  error?: { message?: string };
}

function toAnthropicBlock(p: MessagePart): Record<string, unknown> {
  switch (p.type) {
    case 'text':
      return { type: 'text', text: p.text };
    case 'image':
      return {
        type: 'image',
        source: { type: 'base64', media_type: p.mimeType, data: p.dataBase64 },
      };
    case 'tool-call':
      return { type: 'tool_use', id: p.id, name: p.name, input: p.args ?? {} };
    case 'tool-result': {
      const block: Record<string, unknown> = {
        type: 'tool_result',
        tool_use_id: p.id,
        content: JSON.stringify(p.result ?? {}),
      };
      if (p.isError) block.is_error = true;
      return block;
    }
  }
}

function toAnthropicMessages(messages: ProviderMessage[]) {
  return messages
    .map((m) => ({ role: m.role, content: m.parts.map(toAnthropicBlock) }))
    .filter((m) => m.content.length > 0);
}

export const anthropicProvider: ChatProvider = {
  id: 'anthropic',
  label: 'Anthropic Claude',
  docsUrl: 'https://console.anthropic.com/settings/keys',
  envName: ENV_NAMES.anthropic,
  defaultModel: DEFAULT_MODELS.anthropic,

  async stream(req: StreamRequest, onDelta: (text: string) => void) {
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: 1024,
      stream: true,
      messages: toAnthropicMessages(req.messages),
    };
    if (req.system) body.system = req.system;
    if (typeof req.temperature === 'number') body.temperature = req.temperature;
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const proxy = req.useProxy ? proxyRequest('anthropic', req.model) : null;
    const res = await fetch(proxy?.url || URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(proxy ? proxy.headers : { 'x-api-key': req.apiKey }),
        'anthropic-version': '2023-06-01',
        // Required for calling the Anthropic API directly from a browser.
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) throw await httpError(res);

    let full = '';
    const acc = new Map<number, { id: string; name: string; args: string }>();
    await readSSE(res, (data) => {
      if (data === '[DONE]') return;
      let ev: AnthropicEvent;
      try {
        ev = JSON.parse(data) as AnthropicEvent;
      } catch {
        return;
      }
      if (ev.type === 'error' && ev.error?.message) throw new AIError(ev.error.message);
      if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
        const index = typeof ev.index === 'number' ? ev.index : 0;
        acc.set(index, {
          id: ev.content_block.id || '',
          name: ev.content_block.name || '',
          args: '',
        });
        return;
      }
      if (ev.type === 'content_block_delta' && ev.delta) {
        if (ev.delta.type === 'text_delta') {
          const text = ev.delta.text ?? '';
          if (text) {
            full += text;
            onDelta(text);
          }
        } else if (ev.delta.type === 'input_json_delta') {
          const index = typeof ev.index === 'number' ? ev.index : 0;
          const entry = acc.get(index);
          if (entry) entry.args += ev.delta.partial_json || '';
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
      toolCalls.push({ id: entry.id || `ant_${index + 1}_${name}`, name, args });
    }

    if (!full && toolCalls.length === 0) {
      throw new AIError('Claude returned an empty response. Try again or pick another model.');
    }
    return { text: full, toolCalls };
  },
};
