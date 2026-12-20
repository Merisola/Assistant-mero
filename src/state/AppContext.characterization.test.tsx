// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProvider, useUltron, type AppContextValue } from './AppContext';

vi.mock('../ai/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ai/client')>()),
  streamChat: vi.fn(),
}));
vi.mock('../features/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../features/context')>()),
  loadContext: vi.fn(async () => ({ version: 1 })),
  contextTools: vi.fn(async () => ({ tools: [] })),
  callContextTool: vi.fn(),
}));
vi.mock('../features/browse', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../features/browse')>()),
  browsePage: vi.fn(),
  webAction: vi.fn(),
  findVisibleText: vi.fn(),
  getBridgePrivate: vi.fn(async () => ({ ok: true, pending: [] })),
}));
vi.mock('../lib/favicon', () => ({ updateFavicon: vi.fn() }));
vi.mock('../lib/sound', () => ({ blip: vi.fn() }));
vi.mock('../voice/tts', () => ({ speak: vi.fn(() => false), stopSpeaking: vi.fn() }));

import { streamChat } from '../ai/client';
import { browsePage, findVisibleText, webAction } from '../features/browse';
import { callContextTool, contextTools } from '../features/context';

let app: AppContextValue;
function Probe() { app = useUltron(); return null; }
const page = { ok: true as const, url: 'https://example.com/', title: 'Example', snapshot: '[e1] button "Continue"', text: 'Example', screenshot: '' };
const response = (toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; thoughtSignature?: string }>, text = '') => ({ text, toolCalls, provider: { label: 'Test' }, model: 'test', usedFallback: false });

beforeEach(() => {
  localStorage.clear();
  window.matchMedia = vi.fn().mockReturnValue({ matches: false });
  vi.clearAllMocks();
  vi.mocked(streamChat).mockReset();
  vi.mocked(callContextTool).mockReset();
  vi.mocked(contextTools).mockReset().mockResolvedValue({ tools: [] });
  vi.mocked(browsePage).mockResolvedValue(page);
  vi.mocked(webAction).mockResolvedValue(page);
  render(<AppProvider><Probe /></AppProvider>);
  act(() => app.updateSettings({ apiKey: 'test-key', speak: false, sfx: false }));
});
afterEach(() => cleanup());

async function startAction() {
  vi.mocked(streamChat)
    .mockResolvedValueOnce(response([{ id: 'browse', name: 'browse_page', args: {} }]) as never)
    .mockResolvedValueOnce(response([{ id: 'click', name: 'click_element', args: { ref: 'e1' }, thoughtSignature: 'opaque-signature' }]) as never)
    .mockResolvedValue(response([], 'Done.') as never);
  act(() => app.send('Inspect the current page and click Continue'));
  await waitFor(() => expect(app.messages.some((m) => m.approval?.status === 'pending')).toBe(true));
  return app.messages.find((m) => m.approval?.status === 'pending')!.id;
}

describe('existing agent behavior', () => {
  it('waits for approval before a browser action and replays Gemini thought signatures', async () => {
    const id = await startAction();
    expect(webAction).not.toHaveBeenCalled();
    act(() => { app.approve(id, true); });
    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(3));
    expect(webAction).toHaveBeenCalledTimes(1);
    const request = vi.mocked(streamChat).mock.calls[2][0];
    expect(request.messages.flatMap((m) => m.parts)).toContainEqual(expect.objectContaining({ type: 'tool-call', id: 'click', thoughtSignature: 'opaque-signature' }));
  });

  it('stops a pending approval without executing the action', async () => {
    const id = await startAction();
    act(() => app.stopAll());
    await waitFor(() => expect(app.messages.find((m) => m.id === id)?.actionStatus).toBe('stopped'));
    expect(webAction).not.toHaveBeenCalled();
    expect(streamChat).toHaveBeenCalledTimes(2);
  });

  it('ends the turn on denial without giving the model a chance to work around it', async () => {
    const id = await startAction();
    act(() => { app.approve(id, false); });
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(webAction).not.toHaveBeenCalled();
    expect(streamChat).toHaveBeenCalledTimes(2);
    expect(app.messages.some((m) => m.content.includes('denied click') && m.content.includes('example.com') && m.content.includes('Already completed: read on example.com') && m.content.includes('What would you like me to do instead?'))).toBe(true);
    act(() => app.send('Thanks'));
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(streamChat).toHaveBeenCalledTimes(3);
    expect(webAction).not.toHaveBeenCalled();
  });

  it('re-executes identical successful browser reads and uses its last model call for synthesis', async () => {
    vi.mocked(streamChat).mockResolvedValue(response([{ id: 'read', name: 'browse_page', args: {} }]) as never);
    act(() => app.send('Inspect the page repeatedly'));
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(streamChat).toHaveBeenCalledTimes(6);
    expect(browsePage).toHaveBeenCalledTimes(5);
    expect(vi.mocked(streamChat).mock.calls[5][0].tools).toEqual([]);
  });

  it('synthesizes an answer after the tool-execution budget is exhausted', async () => {
    const calls = Array.from({ length: 17 }, (_, i) => ({ id: `read-${i}`, name: 'browse_page', args: {} }));
    vi.mocked(streamChat).mockImplementationOnce(async () => response(calls) as never)
      .mockImplementationOnce(async (_request, onDelta) => {
        onDelta('I read the page; one requested read was not executed.');
        return response([], 'I read the page; one requested read was not executed.') as never;
      });
    act(() => app.send('Read the current page repeatedly'));
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(browsePage).toHaveBeenCalledTimes(16);
    expect(streamChat).toHaveBeenCalledTimes(2);
    const synthesis = vi.mocked(streamChat).mock.calls[1][0];
    expect(synthesis.tools).toEqual([]);
    expect(synthesis.messages.flatMap((m) => m.parts)).toContainEqual(expect.objectContaining({ type: 'tool-result', id: 'read-16', isError: true, result: expect.objectContaining({ error: expect.stringContaining('budget reached') }) }));
    expect(app.messages.some((m) => m.content.includes('one requested read was not executed'))).toBe(true);
  });

  it('feeds an empty notes search back and continues with a different query', async () => {
    vi.mocked(contextTools).mockResolvedValueOnce({ tools: [{ name: 'notes_search', description: 'Search notes', parameters: {} }] });
    vi.mocked(callContextTool)
      .mockResolvedValueOnce({ ok: true, source: 'notes', fetchedAt: new Date().toISOString(), result: { matches: [] } })
      .mockResolvedValueOnce({ ok: true, source: 'notes', fetchedAt: new Date().toISOString(), result: { matches: [{ path: 'example.md' }] } });
    vi.mocked(streamChat)
      .mockResolvedValueOnce(response([{ id: 'a', name: 'notes_search', args: { query: 'long query' } }]) as never)
      .mockResolvedValueOnce(response([{ id: 'b', name: 'notes_search', args: { query: 'short' } }]) as never)
      .mockResolvedValueOnce(response([], 'Found a note.') as never);
    act(() => app.send('Find my project note'));
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(callContextTool).toHaveBeenCalledTimes(2);
    expect(app.messages.some((m) => m.tool?.summary.includes('(empty)'))).toBe(true);
    const observed = vi.mocked(streamChat).mock.calls[1][0].messages.flatMap((m) => m.parts);
    expect(observed).toContainEqual(expect.objectContaining({ type: 'tool-result', id: 'a', result: expect.objectContaining({ result: { matches: [] } }) }));
  });

  it('reports a draft only after the context tool returns the saved path', async () => {
    vi.mocked(contextTools).mockResolvedValueOnce({ tools: [{ name: 'notes_create_draft', description: 'Save draft', parameters: {} }] });
    vi.mocked(callContextTool).mockResolvedValueOnce({ ok: true, source: 'drafts', fetchedAt: new Date().toISOString(), result: { path: 'C:/drafts/report.md' } });
    vi.mocked(streamChat)
      .mockResolvedValueOnce(response([{ id: 'draft', name: 'notes_create_draft', args: { content: '# Report' } }]) as never)
      .mockResolvedValueOnce(response([], 'Draft saved.') as never);
    act(() => app.send('Save a report note'));
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(callContextTool).toHaveBeenCalledWith('notes_create_draft', { content: '# Report' }, expect.any(AbortSignal));
    expect(app.messages.some((m) => m.tool?.summary === 'Saved local draft: C:/drafts/report.md')).toBe(true);
  });

  it('keeps site approval for subsequent actions in the same turn', async () => {
    vi.mocked(streamChat)
      .mockResolvedValueOnce(response([{ id: 'browse', name: 'browse_page', args: {} }]) as never)
      .mockResolvedValueOnce(response([{ id: 'first', name: 'click_element', args: { ref: 'e1' } }]) as never)
      .mockResolvedValueOnce(response([{ id: 'second', name: 'click_element', args: { ref: 'e1' } }]) as never)
      .mockResolvedValueOnce(response([], 'Done.') as never);
    act(() => app.send('Click twice'));
    await waitFor(() => expect(app.messages.some((m) => m.approval?.status === 'pending')).toBe(true));
    const id = app.messages.find((m) => m.approval?.status === 'pending')!.id;
    act(() => { app.approve(id, true); });
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(webAction).toHaveBeenCalledTimes(2);
    expect(app.messages.filter((m) => m.approval?.status === 'pending')).toHaveLength(0);
  });

  it('does not stop after three missing browser text checks', async () => {
    vi.mocked(findVisibleText).mockResolvedValue({ ok: false, error: 'Not found' });
    vi.mocked(streamChat)
      .mockResolvedValueOnce(response([{ id: 'browse', name: 'browse_page', args: {} }]) as never)
      .mockResolvedValueOnce(response(['one', 'two', 'three'].map((text) => ({ id: text, name: 'find_visible_text', args: { text } }))) as never)
      .mockResolvedValueOnce(response([{ id: 'read', name: 'browse_page', args: {} }]) as never)
      .mockResolvedValueOnce(response([], 'Not observed.') as never);
    act(() => app.send('Check these controls'));
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(findVisibleText).toHaveBeenCalledTimes(3);
    expect(browsePage).toHaveBeenCalledTimes(2);
  });

  it('stops repeating failed information lookups and synthesizes within the model budget', async () => {
    vi.mocked(contextTools).mockResolvedValueOnce({ tools: [{ name: 'notes_search', description: 'Search notes', parameters: {} }] });
    vi.mocked(callContextTool).mockResolvedValue({ ok: true, source: 'notes', fetchedAt: new Date().toISOString(), result: { matches: [] } });
    vi.mocked(streamChat)
      .mockResolvedValueOnce(response([{ id: 'a', name: 'notes_search', args: { query: 'missing' } }]) as never)
      .mockResolvedValueOnce(response([{ id: 'b', name: 'notes_search', args: { query: 'missing' } }]) as never)
      .mockResolvedValueOnce(response([{ id: 'c', name: 'notes_search', args: { query: 'missing' } }]) as never)
      .mockResolvedValueOnce(response([], 'No matching notes.') as never);
    act(() => app.send('Find the missing note'));
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(callContextTool).toHaveBeenCalledTimes(1);
    expect(vi.mocked(streamChat).mock.calls[3][0].tools).toEqual([]);
  });

  it('does not re-execute an identical notes lookup that returned an error', async () => {
    vi.mocked(contextTools).mockResolvedValueOnce({ tools: [{ name: 'notes_search', description: 'Search notes', parameters: {} }] });
    vi.mocked(callContextTool).mockRejectedValue(new Error('Notes unavailable'));
    vi.mocked(streamChat)
      .mockResolvedValueOnce(response([{ id: 'a', name: 'notes_search', args: { query: 'project' } }]) as never)
      .mockResolvedValueOnce(response([{ id: 'b', name: 'notes_search', args: { query: 'project' } }]) as never)
      .mockResolvedValueOnce(response([], 'Notes are unavailable.') as never);
    act(() => app.send('Find the project note'));
    await waitFor(() => expect(app.isStreaming).toBe(false));
    expect(callContextTool).toHaveBeenCalledTimes(1);
    expect(vi.mocked(streamChat).mock.calls[2][0].messages.flatMap((m) => m.parts)).toContainEqual(expect.objectContaining({ type: 'tool-result', id: 'b', isError: true }));
  });
});
