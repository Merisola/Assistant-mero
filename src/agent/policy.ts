import type { PersonaId } from '../types';

/** Total model calls include the final tools-disabled synthesis call. */
export const AGENT_BUDGETS: Record<PersonaId, { modelCalls: number; toolCalls: number }> = {
  dani: { modelCalls: 6, toolCalls: 16 },
  mero: { modelCalls: 6, toolCalls: 16 },
  tester: { modelCalls: 12, toolCalls: 40 },
};

/** Only searches with a meaningful no-match result participate in progress checks. */
export function isInformationLookup(name: string): boolean {
  return name === 'notes_search';
}

export function isEmptyLookup(name: string, result: Record<string, unknown>): boolean {
  if (!isInformationLookup(name)) return false;
  const payload = result.result;
  return !!payload && typeof payload === 'object' && !Array.isArray(payload)
    && Array.isArray((payload as { matches?: unknown }).matches)
    && (payload as { matches: unknown[] }).matches.length === 0;
}

/** Stable key for read-only lookup failures; never used to suppress browser reads. */
export function lookupKey(name: string, args: Record<string, unknown>): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
    return value;
  };
  return JSON.stringify([name, stable(args)]);
}
