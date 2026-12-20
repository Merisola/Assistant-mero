// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { streamChat } from './client';
import { AIError } from './types';
import { geminiProvider } from './providers/gemini';
import type { Settings } from '../types';

afterEach(() => vi.restoreAllMocks());

it('surfaces a persistent Gemini 429 after the bounded retry and fallback', async () => {
  const stream = vi.spyOn(geminiProvider, 'stream').mockRejectedValue(new AIError('rate limited', 429));
  const notices: string[] = [];
  await expect(streamChat({ settings: { provider: 'gemini', apiKey: 'test', model: 'primary' } as Settings, system: '', messages: [], onNotice: (notice) => notices.push(notice) }, () => {}))
    .rejects.toMatchObject({ status: 429 });
  expect(stream).toHaveBeenCalledTimes(3);
  expect(stream.mock.calls.map(([request]) => request.model)).toEqual(['primary', 'primary', 'gemini-3.1-flash-lite']);
  expect(notices).toHaveLength(2);
});
