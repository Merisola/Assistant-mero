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

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

interface GeminiFunctionCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: GeminiFunctionCall;
}

interface GeminiChunk {
  candidates?: {
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  error?: { message?: string };
}

/** Gemini requires functionResponse.response to be an object. */
function asResponseObject(result: unknown): Record<string, unknown> {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  return { result: result ?? null };
}

function toGeminiPart(p: MessagePart): Record<string, unknown> {
  switch (p.type) {
    case 'text':
      return { text: p.text };
    case 'image':
      return { inlineData: { mimeType: p.mimeType, data: p.dataBase64 } };
    case 'tool-call':
      return {
        functionCall: { id: p.id, name: p.name, args: p.args ?? {} },
        // Gemini 3 requires thought signatures to be echoed back on tool calls.
        ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
      };
    case 'tool-result':
      return { functionResponse: { id: p.id, name: p.name, response: asResponseObject(p.result) } };
  }
}

function toContents(messages: ProviderMessage[]) {
  return messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: m.parts.map(toGeminiPart),
  }));
}

/**
 * Google Gemini (native generateContent streaming + function calling).
 * NOTE: AQ.-prefixed auth keys work via the x-goog-api-key header (or ?key=).
 * Sending them as Authorization: Bearer returns a misleading 401.
 */
export const geminiProvider: ChatProvider = {
  id: 'gemini',
  label: 'Google Gemini',
  docsUrl: 'https://aistudio.google.com/api-keys',
  envName: ENV_NAMES.gemini,
  defaultModel: DEFAULT_MODELS.gemini,

  async stream(req: StreamRequest, onDelta: (text: string) => void) {
    const proxy = req.useProxy ? proxyRequest('gemini', req.model) : null;
    const url = proxy?.url || `${BASE}/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`;
    const body: Record<string, unknown> = {
      contents: toContents(req.messages),
      generationConfig: {},
    };
    if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
    if (typeof req.temperature === 'number') {
      (body.generationConfig as Record<string, unknown>).temperature = req.temperature;
    }
    if (req.tools?.length) {
      body.tools = [
        {
          functionDeclarations: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(proxy ? proxy.headers : { 'x-goog-api-key': req.apiKey }),
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) throw await httpError(res);

    let full = '';
    let blocked = '';
    const toolCalls: ToolCall[] = [];
    await readSSE(res, (data) => {
      if (data === '[DONE]') return;
      let chunk: GeminiChunk;
      try {
        chunk = JSON.parse(data) as GeminiChunk;
      } catch {
        return;
      }
      if (chunk.error?.message) throw new AIError(chunk.error.message);
      if (chunk.promptFeedback?.blockReason) blocked = chunk.promptFeedback.blockReason;
      const parts = chunk.candidates?.[0]?.content?.parts;
      if (!parts) return;
      for (const p of parts) {
        if (p.functionCall && typeof p.functionCall.name === 'string') {
          const name = p.functionCall.name;
          const id =
            typeof p.functionCall.id === 'string' && p.functionCall.id
              ? p.functionCall.id
              : `gem_${toolCalls.length + 1}_${name}`;
          const rawArgs = p.functionCall.args;
          const args =
            rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
              ? (rawArgs as Record<string, unknown>)
              : {};
          const thoughtSignature =
            typeof p.thoughtSignature === 'string' && p.thoughtSignature
              ? p.thoughtSignature
              : undefined;
          toolCalls.push({
            id,
            name,
            args,
            ...(thoughtSignature ? { thoughtSignature } : {}),
          });
        } else if (typeof p.text === 'string' && p.text && !p.thought) {
          full += p.text;
          onDelta(p.text);
        }
      }
    });

    if (!full && toolCalls.length === 0) {
      throw new AIError(
        blocked
          ? `Gemini blocked the response (${blocked}).`
          : 'Gemini returned an empty response. Try again or pick another model.',
      );
    }
    return { text: full, toolCalls };
  },
};
