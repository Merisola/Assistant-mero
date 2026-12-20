export function needsAspioGuide(persona: string, text: string): boolean {
  const withoutGuide = /\b(?:proceed|continue|go ahead)\s+without\s+(?:the\s+)?(?:aspio\s+)?guide\b/i.test(text);
  return persona === 'tester' && !withoutGuide &&
    (/aspio\s+qa\s+guide/i.test(text) || (/aspio/i.test(text) && /\b(test|testing|plan|edge cases|bug report)\b/i.test(text)));
}

export async function readAspioGuide(
  available: boolean,
  read: () => Promise<{ result: unknown }>,
): Promise<string> {
  if (!available) throw new Error('Context Bridge or notes source is unavailable');
  const response = await read();
  const guide = response.result as { content?: unknown } | null;
  if (typeof guide?.content !== 'string' || !guide.content.trim()) throw new Error('The guide is empty or invalid');
  return guide.content;
}
