import { AIError } from '../ai/types';

export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  return typeof err === 'object' && (err as { name?: string }).name === 'AbortError';
}

/** Turns any thrown value into a short, user-readable sentence. */
export function errorMessage(err: unknown): string {
  if (err instanceof AIError) return err.message;
  if (err instanceof Error) {
    if (/failed to fetch|networkerror|load failed|network request failed/i.test(err.message)) {
      return "Couldn't reach the provider. Check your internet connection and try again.";
    }
    return err.message || 'Something went wrong.';
  }
  return 'Something went wrong.';
}
