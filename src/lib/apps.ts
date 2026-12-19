export type AppActionId =
  | 'open_calculator'
  | 'open_notepad'
  | 'open_explorer'
  | 'open_downloads'
  | 'open_custom';

export interface AppRequest {
  /** Display name, e.g. "Calculator". */
  app: string;
  /** Allowlisted Action Bridge id, or null when the app isn't on the allowlist. */
  action: AppActionId | null;
}

const ALLOWLIST: { pattern: RegExp; action: AppActionId; label: string }[] = [
  { pattern: /^(?:windows\s+)?(?:calc|calculator)$/i, action: 'open_calculator', label: 'Calculator' },
  { pattern: /^(?:windows\s+)?(?:notepad|note\s?pad)$/i, action: 'open_notepad', label: 'Notepad' },
  {
    pattern: /^(?:file\s+explorer|explorer|file\s+manager|files|this\s+pc|my\s+computer)$/i,
    action: 'open_explorer',
    label: 'File Explorer',
  },
  {
    pattern: /^(?:my\s+)?downloads?(?:\s+folder)?$/i,
    action: 'open_downloads',
    label: 'Downloads folder',
  },
  {
    pattern: /^(?:custom\s+script|custom\s+action|my\s+script)$/i,
    action: 'open_custom',
    label: 'Custom script',
  },
];

/**
 * Detects short "open/launch/start <app>" requests. Returns the display name
 * plus the allowlisted Action Bridge id (or null when not on the allowlist).
 */
export function parseAppRequest(text: string): AppRequest | null {
  const m =
    /^\s*(?:please\s+|can you\s+|could you\s+|hey\s+\w+[,\s]+)?(?:open|launch|start)\s+(.+)$/i.exec(
      text.trim(),
    );
  if (!m) return null;
  const raw = m[1]
    .trim()
    .replace(/^(?:the|my)\s+/i, '')
    .replace(/\s+/g, ' ');
  if (!raw || raw.length > 40) return null;
  for (const entry of ALLOWLIST) {
    if (entry.pattern.test(raw)) return { app: entry.label, action: entry.action };
  }
  return { app: raw.charAt(0).toUpperCase() + raw.slice(1), action: null };
}
