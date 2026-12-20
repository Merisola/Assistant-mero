import type { ProviderId } from '../types';

export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; dataBase64: string }
  | {
      type: 'tool-call';
      id: string;
      name: string;
      args: Record<string, unknown>;
      /** Gemini 3 thought signature (must be echoed back on the same part). */
      thoughtSignature?: string;
    }
  | { type: 'tool-result'; id: string; name: string; result: unknown; isError?: boolean };

export interface ProviderMessage {
  role: 'user' | 'assistant';
  parts: MessagePart[];
}

/** A tool the model may call (JSON Schema uses lowercase types; Gemini-compatible). */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Opaque thought signature attached by Gemini 3 function calls. */
  thoughtSignature?: string;
}

export interface StreamResult {
  text: string;
  toolCalls: ToolCall[];
}

export interface StreamRequest {
  system: string;
  messages: ProviderMessage[];
  apiKey: string;
  useProxy?: boolean;
  model: string;
  temperature?: number;
  signal?: AbortSignal;
  tools?: ToolDefinition[];
}

export interface ChatProvider {
  id: ProviderId;
  label: string;
  docsUrl: string;
  envName: string;
  defaultModel: string;
  stream(req: StreamRequest, onDelta: (text: string) => void): Promise<StreamResult>;
}

export class AIError extends Error {
  /** HTTP status code when the failure came from a non-OK response. */
  status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'AIError';
    this.status = status;
  }
}
