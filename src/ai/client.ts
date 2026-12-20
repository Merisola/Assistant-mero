import { FALLBACK_MODELS, keyFor, modelFor } from '../config/presets';
import type { ProviderId, Settings } from '../types';
import {
  AIError,
  type ChatProvider,
  type ProviderMessage,
  type ToolCall,
  type ToolDefinition,
} from './types';
import { geminiProvider } from './providers/gemini';
import { openaiProvider } from './providers/openai';
import { anthropicProvider } from './providers/anthropic';
import { hosted } from './serverProxy';

export const PROVIDERS: Record<ProviderId, ChatProvider> = {
  gemini: geminiProvider,
  openai: openaiProvider,
  anthropic: anthropicProvider,
};

export const PROVIDER_LIST: ChatProvider[] = [geminiProvider, openaiProvider, anthropicProvider];

export function providerFor(id: ProviderId): ChatProvider {
  return PROVIDERS[id] ?? geminiProvider;
}

export interface StreamChatParams {
  settings: Settings;
  system: string;
  messages: ProviderMessage[];
  temperature?: number;
  signal?: AbortSignal;
  /** Extra tools exposed to the model (e.g. the browsing tools). */
  tools?: ToolDefinition[];
  /** Called when a retry/fallback is about to happen (for the activity log). */
  onNotice?: (msg: string) => void;
}

export interface StreamChatResult {
  text: string;
  toolCalls: ToolCall[];
  provider: ChatProvider;
  /** Model that actually produced the reply. */
  model: string;
  usedFallback: boolean;
}

/** 429, 5xx and network failures are worth retrying; 4xx auth/model errors are not. */
function isRetryable(err: unknown): boolean {
  if (err instanceof AIError) {
    return err.status === 429 || (typeof err.status === 'number' && err.status >= 500);
  }
  return err instanceof TypeError;
}

function briefReason(err: unknown): string {
  if (err instanceof AIError) return err.message.split(':')[0] || 'provider error';
  return 'network error';
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(abortError());
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Streams one model step with retry + fallback:
 * - Retryable failure (429, 5xx, network) → retry the primary model once after
 *   a short backoff.
 * - Still failing → fall back to the provider's secondary model.
 * - A fallback only happens if nothing has been streamed yet, so partial
 *   replies never get mixed across models.
 * - The step may end with tool calls instead of (or alongside) text.
 */
export async function streamChat(
  params: StreamChatParams,
  onDelta: (delta: string) => void,
): Promise<StreamChatResult> {
  const { settings, system, messages, temperature, signal, tools, onNotice } = params;
  const provider = providerFor(settings.provider);
  const apiKey = keyFor(settings);
  const primaryModel = modelFor(settings);

  const models: string[] = [primaryModel];
  for (const m of FALLBACK_MODELS[settings.provider] ?? []) {
    if (!models.includes(m)) models.push(m);
  }

  let lastErr: unknown;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const maxTries = i === 0 ? 2 : 1;
    for (let t = 0; t < maxTries; t++) {
      if (signal?.aborted) throw abortError();
      let emitted = false;
      try {
        const step = await provider.stream(
          { system, messages, apiKey, useProxy: hosted && !apiKey, model, temperature, signal, tools },
          (delta) => {
            emitted = true;
            onDelta(delta);
          },
        );
        return {
          text: step.text,
          toolCalls: step.toolCalls,
          provider,
          model,
          usedFallback: i > 0,
        };
      } catch (err) {
        lastErr = err;
        if (signal?.aborted) throw err;
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        if (emitted) throw err;
        if (!isRetryable(err)) throw err;

        if (t < maxTries - 1) {
          const wait = 900 + Math.floor(Math.random() * 500);
          onNotice?.(`${provider.label} hiccuped (${briefReason(err)}). Retrying once…`);
          await sleep(wait, signal);
          continue;
        }
        const next = models[i + 1];
        if (next) {
          onNotice?.(`${provider.label} still unavailable. Switching to fallback model ${next}…`);
        }
      }
    }
  }
  throw lastErr;
}
