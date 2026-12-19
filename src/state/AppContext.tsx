import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  FONTS,
  STATUS_LABEL,
  THEMES,
  keyFor,
  sanitizeSettings,
} from '../config/presets';
import { PERSONAS } from '../config/personas';
import { accentOf, luminance } from '../lib/color';
import { updateFavicon } from '../lib/favicon';
import { blip } from '../lib/sound';
import { parseAppRequest } from '../lib/apps';
import { errorMessage, isAbortError } from '../lib/text';
import { providerFor, streamChat, type StreamChatResult } from '../ai/client';
import { buildProviderMessages, buildSystemPrompt, temperatureFor } from '../ai/prompt';
import type { MessagePart, ProviderMessage, ToolCall } from '../ai/types';
import { startRecognition, speechRecognitionAvailable, type SttSession } from '../voice/stt';
import { speak, stopSpeaking } from '../voice/tts';
import { captureFrame, requestScreenShare, stopStream } from '../features/screenShare';
import { runAction } from '../features/actions';
import {
  BROWSING_TOOLS,
  WEB_START_HINT,
  browsePage,
  dataUrlToImagePart,
  hostOf,
  snapshotTarget,
  webAction,
  type PageBundle,
  type WebActionBundle,
  type WebResult,
} from '../features/browse';
import type {
  ChatItem,
  EvItem,
  OrbStatus,
  PageId,
  Persona,
  PersonaId,
  Settings,
  ToolTrace,
} from '../types';

const CFG_KEY = 'danicfg';
const MEM_KEY = 'danimem';
const PERSONA_KEY = 'ultron.persona';
const DEFAULT_MEMORY = [
  'Prefers blunt feedback',
  'Aiming for a senior PM role',
  'Mentors people in tech',
  'Likes a bit of goofiness',
];

let idCounter = 0;
function uid(): string {
  idCounter += 1;
  return `id_${Date.now().toString(36)}_${idCounter}`;
}

function clipText(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Human-readable target from a snapshot line, e.g. `button "Sign in" (disabled)` → `button "Sign in"`. */
function cleanSnapshotTarget(line: string): string {
  const s = line
    .replace(/\s*->\s*\S+.*$/, '')
    .replace(/\s+value=.*$/, '')
    .replace(/\s+options=\[.*$/, '')
    .replace(/(\s*\((?:empty|unchecked|checked|typing blocked|disabled|required|download link|multi-select)\))+\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clipText(s || 'that element', 80);
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(CFG_KEY);
    if (raw) return sanitizeSettings(JSON.parse(raw));
  } catch {
    /* corrupted storage — use defaults */
  }
  return sanitizeSettings({});
}

function loadMemory(): string[] {
  try {
    const raw = localStorage.getItem(MEM_KEY);
    if (raw) {
      const arr: unknown = JSON.parse(raw);
      if (Array.isArray(arr)) return arr.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    /* ignore */
  }
  return [...DEFAULT_MEMORY];
}

function loadPersona(): PersonaId {
  try {
    const raw = localStorage.getItem(PERSONA_KEY);
    if (raw === 'dani' || raw === 'mero' || raw === 'tester') return raw;
  } catch {
    /* ignore */
  }
  return 'dani';
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!el || !el.tagName) return false;
  return (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.tagName === 'BUTTON' ||
    el.isContentEditable === true
  );
}

export interface PipState {
  win: Window;
  root: HTMLElement;
}

export interface AppContextValue {
  settings: Settings;
  updateSettings: (patch: Partial<Settings>) => void;
  replaceSettings: (patch: Partial<Settings>) => void;
  resetSettings: () => void;

  persona: Persona;
  setPersona: (id: PersonaId) => void;

  page: PageId;
  setPage: (page: PageId) => void;

  status: OrbStatus;
  interim: string;

  messages: ChatItem[];
  isStreaming: boolean;
  send: (text: string) => void;
  approve: (id: string, ok: boolean) => void;

  events: EvItem[];
  logEvent: (text: string) => void;

  memory: string[];
  addMemory: (text: string) => void;
  forgetMemory: (index: number) => void;

  toast: (msg: string) => void;

  listening: boolean;
  sttSupported: boolean;
  startMic: () => void;
  stopMic: () => void;

  sharing: boolean;
  screenStream: MediaStream | null;
  screenVideoRef: RefObject<HTMLVideoElement | null>;
  screenSupported: boolean;
  toggleShare: () => void;

  stopAll: () => void;

  pip: PipState | null;
  togglePip: () => void;

  stageRef: RefObject<HTMLDivElement | null>;
  toggleFocus: () => void;
}

const Ctx = createContext<AppContextValue | null>(null);

export function useUltron(): AppContextValue {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useUltron must be used inside <AppProvider>');
  return ctx;
}

export function AppProvider({ children }: { children: ReactNode }) {
  /* ---------- state ---------- */
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [personaId, setPersonaId] = useState<PersonaId>(loadPersona);
  const persona = PERSONAS[personaId];
  const [page, setPage] = useState<PageId>('talk');
  const [messages, setMessages] = useState<ChatItem[]>(() => [
    { id: uid(), role: 'assistant', content: PERSONAS[personaId].greeting },
  ]);
  const [events, setEvents] = useState<EvItem[]>([]);
  const [memory, setMemory] = useState<string[]>(loadMemory);
  const [status, setStatus] = useState<OrbStatus>('idle');
  const [interim, setInterim] = useState('');
  const [listening, setListening] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [pip, setPip] = useState<PipState | null>(null);
  const [toastMsg, setToastMsg] = useState('');

  /* ---------- refs mirroring latest values for async callbacks ---------- */
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const personaRef = useRef(persona);
  personaRef.current = persona;
  const memoryRef = useRef(memory);
  memoryRef.current = memory;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const abortRef = useRef<AbortController | null>(null);
  const isStreamingRef = useRef(false);
  const sttRef = useRef<SttSession | null>(null);
  const listeningRef = useRef(false);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const pipRef = useRef<PipState | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const ttsTokenRef = useRef(0);
  const toastTimerRef = useRef<number | undefined>(undefined);
  const startMicRef = useRef<() => void>(() => {});
  const stopMicRef = useRef<() => void>(() => {});
  const sendRef = useRef<(text: string) => void>(() => {});
  /** Resolves the agent loop's pending web-action approval card. */
  const webApprovalRef = useRef<{ id: string; resolve: (ok: boolean) => void } | null>(null);

  /* ---------- logging + toast ---------- */
  const logEvent = useCallback((text: string) => {
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setEvents((prev) => [{ id: uid(), time, text }, ...prev].slice(0, 200));
  }, []);

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(''), 3500);
  }, []);

  /* ---------- settings ---------- */
  const replaceSettings = useCallback((patch: Partial<Settings>) => {
    setSettings((s) => sanitizeSettings({ ...s, ...patch }));
  }, []);

  const updateSettings = replaceSettings;

  const resetSettings = useCallback(() => {
    setSettings(sanitizeSettings({}));
  }, []);

  // Apply theme tokens to the document and persist.
  useEffect(() => {
    const st = document.documentElement.style;
    const t = THEMES[settings.theme];
    st.setProperty('--bg', t.bg);
    st.setProperty('--pan', t.pan);
    st.setProperty('--line', t.line);
    st.setProperty('--tx', t.tx);
    st.setProperty('--mu', t.mu);
    const accent = accentOf(settings);
    st.setProperty('--ac', accent);
    st.setProperty('--ink', luminance(accent) > 0.55 ? '#1a1206' : '#fff');
    st.setProperty('--f', FONTS[settings.font]);
    st.setProperty('--blur', `${settings.blur}px`);
    st.setProperty('--r', `${settings.radius}px`);
    st.setProperty('--bgo', String((100 - settings.dim) / 100));
    document.documentElement.dataset.perf = settings.perf;

    const cur = pipRef.current;
    if (cur) {
      cur.win.document.documentElement.style.cssText = document.documentElement.style.cssText;
      cur.win.document.documentElement.dataset.perf = settings.perf;
    }

    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(settings));
    } catch {
      /* storage unavailable */
    }
  }, [settings]);

  // Window title + favicon follow persona and orb state.
  useEffect(() => {
    document.title = `${persona.name} · ${STATUS_LABEL[status].tag}`;
    updateFavicon(settings, status);
  }, [persona.name, status, settings]);

  // Blips on state changes (respects the sound-effects toggle).
  const sfxRef = useRef(settings.sfx);
  sfxRef.current = settings.sfx;
  useEffect(() => {
    const freq = status === 'listening' ? 660 : status === 'idle' ? 440 : 0;
    blip(freq, sfxRef.current);
  }, [status]);

  useEffect(() => {
    try {
      localStorage.setItem(MEM_KEY, JSON.stringify(memory));
    } catch {
      /* ignore */
    }
  }, [memory]);

  useEffect(() => {
    try {
      localStorage.setItem(PERSONA_KEY, personaId);
    } catch {
      /* ignore */
    }
  }, [personaId]);

  /* ---------- speech helpers ---------- */
  const cancelSpeech = useCallback(() => {
    ttsTokenRef.current += 1;
    stopSpeaking();
  }, []);

  const abortStream = useCallback(() => {
    const ac = abortRef.current;
    abortRef.current = null;
    isStreamingRef.current = false;
    setIsStreaming(false);
    if (ac) ac.abort();
  }, []);

  /* ---------- action bridge (native desktop actions) ---------- */
  const finishAction = useCallback(
    async (id: string, action: string, app: string, logName: string, prefix: string) => {
      const result = await runAction(action);
      if (result.ok) {
        const label = result.label || app;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === id ? { ...m, content: `${prefix}${label} launched.`, error: false } : m,
          ),
        );
        logEvent(`launched: ${logName}`);
        toast(`Launched ${label}`);
        return;
      }
      const why = result.offline
        ? 'couldn\'t reach the local Action Bridge, so nothing was opened. Start it with "python bridge/action_bridge.py" and try again.'
        : `the Action Bridge refused it (${result.error}), so nothing was opened.`;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === id
            ? {
                ...m,
                error: true,
                content: prefix ? `${prefix}couldn't open ${app}: ${why}` : `Couldn't open ${app}: ${why}`,
              }
            : m,
        ),
      );
      logEvent(`Open ${app} failed: ${result.offline ? 'bridge unreachable' : result.error}`);
      if (result.offline) toast('Action Bridge is not running');
    },
    [logEvent, toast],
  );

  /* ---------- web-action approval (pauses the browsing agent) ---------- */
  const waitForWebApproval = useCallback(
    (cardId: string, signal: AbortSignal): Promise<'approved' | 'denied' | 'aborted'> =>
      new Promise((resolve) => {
        if (signal.aborted) {
          resolve('aborted');
          return;
        }
        const onAbort = () => {
          if (webApprovalRef.current?.id === cardId) webApprovalRef.current = null;
          resolve('aborted');
        };
        signal.addEventListener('abort', onAbort, { once: true });
        webApprovalRef.current = {
          id: cardId,
          resolve: (ok) => {
            signal.removeEventListener('abort', onAbort);
            webApprovalRef.current = null;
            resolve(ok ? 'approved' : 'denied');
          },
        };
      }),
    [],
  );

  /* ---------- send / chat ---------- */
  const send = useCallback(
    (raw: string) => {
      const text = raw.trim();
      if (!text || isStreamingRef.current) return;
      cancelSpeech();
      logEvent('Message sent');

      const settingsNow = settingsRef.current;
      const personaNow = personaRef.current;

      // If screen sharing is active, attach a real snapshot to this message.
      let image: string | undefined;
      if (screenStreamRef.current && screenVideoRef.current) {
        const frame = captureFrame(screenVideoRef.current);
        if (frame) image = frame;
      }
      const userItem: ChatItem = { id: uid(), role: 'user', content: text, image };

      // "Open <app>" requests go through the local Action Bridge allowlist.
      const appReq = parseAppRequest(text);
      if (appReq) {
        const aiId = uid();
        if (!appReq.action) {
          const allowed =
            'Calculator, Notepad, File Explorer, Downloads folder, or the custom script';
          setMessages((prev) => [
            ...prev,
            userItem,
            {
              id: aiId,
              role: 'assistant',
              content: `I can't open ${appReq.app}: it isn't on the Action Bridge allowlist. Allowed actions: ${allowed}.`,
            },
          ]);
          logEvent(`Open ${appReq.app} refused: not on allowlist`);
          setStatus('idle');
          return;
        }
        const action = appReq.action;
        const logName = action.replace(/^open_/, '');
        if (settingsNow.askApps) {
          const card: ChatItem = {
            id: aiId,
            role: 'assistant',
            content: `I'd like to open ${appReq.app}. Is that okay?`,
            approval: { app: appReq.app, action, status: 'pending' },
          };
          setMessages((prev) => [...prev, userItem, card]);
          logEvent(`Approval requested: open ${appReq.app}`);
          setStatus('idle');
          return;
        }
        // Auto-approved: "Ask before opening apps" is off → launch via bridge.
        setMessages((prev) => [
          ...prev,
          userItem,
          {
            id: aiId,
            role: 'assistant',
            content: `Launching ${appReq.app}…`,
            approval: { app: appReq.app, action, status: 'approved' },
          },
        ]);
        setStatus('idle');
        void finishAction(aiId, action, appReq.app, logName, '');
        return;
      }

      const provider = providerFor(settingsNow.provider);
      const apiKey = keyFor(settingsNow);

      setMessages((prev) => [...prev, userItem]);
      if (!apiKey) {
        setMessages((prev) => [
          ...prev,
          {
            id: uid(),
            role: 'assistant',
            error: true,
            content: `No API key for ${provider.label}. Paste one in Settings → AI provider, or set ${provider.envName} in .env.local.`,
          },
        ]);
        logEvent('Error: missing API key');
        toast('Add an API key in Settings to chat.');
        setStatus('idle');
        return;
      }

      const system = buildSystemPrompt(personaNow, settingsNow, memoryRef.current, {
        hasImage: Boolean(image),
        browsing: true,
      });
      const agentMessages: ProviderMessage[] = buildProviderMessages([
        ...messagesRef.current,
        userItem,
      ]);
      const temperature = temperatureFor(settingsNow);

      const ac = new AbortController();
      abortRef.current = ac;
      isStreamingRef.current = true;
      setIsStreaming(true);
      setStatus('thinking');

      const owns = () => abortRef.current === ac;
      const cleanup = () => {
        if (!owns()) return false;
        abortRef.current = null;
        isStreamingRef.current = false;
        setIsStreaming(false);
        return true;
      };

      void (async () => {
        let currentPage: PageBundle | null = null;
        const approvedSites = new Set<string>();
        let webApprovalDenied = false;

        const setCard = (cardId: string, patch: Partial<ChatItem>) => {
          setMessages((prev) => prev.map((m) => (m.id === cardId ? { ...m, ...patch } : m)));
        };

        const addTrace = (trace: ToolTrace): string => {
          const id = uid();
          setMessages((prev) => [...prev, { id, role: 'assistant', content: '', tool: trace }]);
          return id;
        };

        const patchTrace = (id: string, patch: Partial<ToolTrace>) => {
          setMessages((prev) =>
            prev.map((m) => (m.id === id && m.tool ? { ...m, tool: { ...m.tool, ...patch } } : m)),
          );
        };

        type ToolOutcome = {
          result: Record<string, unknown>;
          isError: boolean;
          images: MessagePart[];
        };

        const failureText = (res: { error: string; offline?: boolean }): string =>
          res.offline
            ? `Web Bridge unreachable. It isn't running — start it with "${WEB_START_HINT}". Nothing was changed.`
            : res.error;

        /** Runs one browsing tool call. Returns null when the user stopped the run. */
        const runTool = async (call: ToolCall): Promise<ToolOutcome | null> => {
          if (ac.signal.aborted) return null;
          const args = call.args ?? {};

          if (call.name === 'browse_page') {
            const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
            const shownUrl = /^[a-z][a-z0-9+.-]*:/i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
            const traceId = addTrace({
              kind: 'browse',
              label: 'Browse',
              summary: rawUrl ? `Opening ${hostOf(shownUrl)}…` : 'Reading the current page…',
              status: 'running',
            });
            let res: WebResult<PageBundle>;
            try {
              res = await browsePage(rawUrl || undefined, ac.signal);
            } catch (err) {
              if (isAbortError(err)) throw abortError();
              throw err;
            }
            if (ac.signal.aborted) return null;
            if (res.ok) {
              currentPage = res;
              const host = hostOf(res.url);
              patchTrace(traceId, {
                status: 'ok',
                summary: `Browsed ${host} — ${res.title || res.url}`,
                shot: res.screenshot || undefined,
              });
              logEvent(`Browsed ${host}`);
              const img = res.screenshot ? dataUrlToImagePart(res.screenshot) : null;
              return {
                result: {
                  ok: true,
                  url: res.url,
                  title: res.title,
                  snapshot: res.snapshot,
                  text: res.text,
                },
                isError: false,
                images: img ? [img] : [],
              };
            }
            const blocked = res.code === 'BLOCKED' || res.code === 'DOMAIN_NOT_ALLOWED';
            const errorText = failureText(res);
            patchTrace(traceId, {
              status: blocked ? 'blocked' : 'error',
              summary: res.offline
                ? `Couldn't browse: Web Bridge unreachable — run "${WEB_START_HINT}".`
                : blocked
                  ? `Blocked — ${errorText}`
                  : `Couldn't browse: ${errorText}`,
            });
            logEvent(
              res.offline
                ? 'Browse failed: Web Bridge unreachable'
                : `Browse ${blocked ? 'blocked' : 'failed'}: ${res.error}`,
            );
            return {
              result: { ok: false, blocked: blocked || undefined, error: errorText },
              isError: true,
              images: [],
            };
          }

          if (call.name === 'go_back') {
            const traceId = addTrace({
              kind: 'back',
              label: 'Back',
              summary: 'Going back…',
              status: 'running',
            });
            let res: WebResult<WebActionBundle>;
            try {
              res = await webAction({ op: 'back' }, ac.signal);
            } catch (err) {
              if (isAbortError(err)) throw abortError();
              throw err;
            }
            if (ac.signal.aborted) return null;
            if (res.ok) {
              currentPage = res;
              const host = hostOf(res.url);
              patchTrace(traceId, {
                status: 'ok',
                summary: `Went back to ${host} — ${res.title || res.url}`,
                shot: res.screenshot || undefined,
              });
              logEvent(`Browsed back -> ${host}`);
              const img = res.screenshot ? dataUrlToImagePart(res.screenshot) : null;
              return {
                result: {
                  ok: true,
                  action: 'back',
                  summary: res.summary || 'went back',
                  url: res.url,
                  title: res.title,
                  snapshot: res.snapshot,
                  text: res.text,
                },
                isError: false,
                images: img ? [img] : [],
              };
            }
            const blocked = res.code === 'BLOCKED' || res.code === 'DOMAIN_NOT_ALLOWED';
            const errorText = failureText(res);
            patchTrace(traceId, {
              status: blocked ? 'blocked' : 'error',
              summary: res.offline
                ? `Couldn't go back: Web Bridge unreachable — run "${WEB_START_HINT}".`
                : `Couldn't go back: ${errorText}`,
            });
            logEvent(
              res.offline
                ? 'Browsing back failed: Web Bridge unreachable'
                : `Browsing back ${blocked ? 'blocked' : 'failed'}: ${res.error}`,
            );
            return {
              result: { ok: false, blocked: blocked || undefined, error: errorText },
              isError: true,
              images: [],
            };
          }

          const op =
            call.name === 'click_element'
              ? 'click'
              : call.name === 'type_text'
                ? 'type'
                : call.name === 'submit_form'
                  ? 'submit'
                  : null;
          if (!op) {
            return {
              result: { ok: false, error: `Unknown tool: ${call.name}` },
              isError: true,
              images: [],
            };
          }

          if (!currentPage) {
            return {
              result: {
                ok: false,
                error:
                  'No page is loaded in this turn. Call browse_page first to open the page and get its snapshot refs.',
              },
              isError: true,
              images: [],
            };
          }
          const page = currentPage;
          const host = hostOf(page.url);
          const site = new URL(page.url).origin;
          const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
          const line = /^e\d{1,4}$/.test(ref) ? snapshotTarget(page.snapshot, ref) : null;
          if (!line) {
            return {
              result: {
                ok: false,
                error: `Ref ${ref || '(missing)'} isn't in the latest snapshot for ${host}. Call browse_page (no url) to refresh the snapshot and refs.`,
              },
              isError: true,
              images: [],
            };
          }
          const descRaw = typeof args.description === 'string' ? args.description.trim() : '';
          const target = descRaw ? clipText(descRaw, 80) : cleanSnapshotTarget(line);

          let text = '';
          if (op === 'type') {
            if (typeof args.text !== 'string' || !args.text) {
              return {
                result: { ok: false, error: 'Missing text to type.' },
                isError: true,
                images: [],
              };
            }
            if (args.text.length > 500) {
              return {
                result: { ok: false, error: 'Text is too long (max 500 characters).' },
                isError: true,
                images: [],
              };
            }
            text = args.text;
            // Pre-check: the snapshot marks password/payment fields as (typing blocked).
            if (line.includes('(typing blocked)')) {
              addTrace({
                kind: 'type',
                label: 'Type',
                summary: `Blocked — ${target} looks like a password or payment field.`,
                status: 'blocked',
              });
              logEvent(`Browsing type blocked: protected field on ${host}`);
              return {
                result: {
                  ok: false,
                  blocked: true,
                  error:
                    'That looks like a password or payment field. Typing into it is hard-blocked (hard denylist).',
                },
                isError: true,
                images: [],
              };
            }
          }

          if (webApprovalDenied) {
            return {
              result: { ok: false, denied: true, error: 'The user denied web actions for this task. Stop and ask what they want instead.' },
              isError: true,
              images: [],
            };
          }

          let question: string;
          if (op === 'click') {
            question = `I'd like to click ${target} on ${host}. Is that okay?`;
          } else if (op === 'type') {
            const preview = clipText(text.replace(/"/g, "'"), 60);
            question = `I'd like to type "${preview}" into ${target} on ${host}. Is that okay?`;
          } else {
            question = `I'd like to submit the form containing ${target} on ${host}. Is that okay?`;
          }
          question += ` Approval also allows further clicks, typing and form submissions on ${site} for this task only (up to ${settingsNow.webStepLimit} browsing actions). You can stop the task; existing safety blocks still apply.`;

          const cardId = uid();
          const alreadyApproved = approvedSites.has(site);
          setMessages((prev) => [
            ...prev,
            {
              id: cardId,
              role: 'assistant',
              content: alreadyApproved ? `Task approved — preparing ${op} on ${host}…` : question,
              approval: {
                app: target,
                status: alreadyApproved ? 'approved' : 'pending',
                web: { op, ref, text: op === 'type' ? text : undefined, target, host },
              },
            },
          ]);
          if (!alreadyApproved) logEvent(`Browsing task approval requested: ${op} ${ref} on ${site}`);
          setStatus('thinking');

          const decision = alreadyApproved ? 'approved' : await waitForWebApproval(cardId, ac.signal);
          if (decision === 'aborted') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === cardId && m.approval
                  ? {
                      ...m,
                      content: `${question} Stopped.`,
                      approval: { ...m.approval, status: 'denied' },
                    }
                  : m,
              ),
            );
            logEvent(`Browsing ${op} stopped (${host})`);
            return null;
          }
          if (decision === 'denied') {
            webApprovalDenied = true;
            setMessages((prev) =>
              prev.map((m) => (m.id === cardId ? { ...m, content: `${question} Denied.` } : m)),
            );
            logEvent(`Browsing ${op} denied (${host})`);
            return {
              result: {
                ok: false,
                denied: true,
                error:
                  'The user denied this action. Do not retry it; ask the user what they want instead.',
              },
              isError: true,
              images: [],
            };
          }

          approvedSites.add(site);

          const gerund = op === 'click' ? 'clicking' : op === 'type' ? 'typing' : 'submitting';
          setCard(cardId, { content: `Approved — ${gerund}…`, error: false });
          logEvent(`Browsing ${op} approved (${host})`);
          let res: WebResult<WebActionBundle>;
          try {
            res = await webAction({ op, ref, text: op === 'type' ? text : undefined, expectedUrl: page.url }, ac.signal);
          } catch (err) {
            if (isAbortError(err)) {
              setCard(cardId, {
                content: 'Approved — stopped before the Web Bridge answered.',
                error: true,
              });
              return null;
            }
            throw err;
          }
          if (ac.signal.aborted) {
            setCard(cardId, {
              content: 'Approved — stopped before the Web Bridge answered.',
              error: true,
            });
            return null;
          }
          if (res.ok) {
            currentPage = res;
            const done =
              op === 'click'
                ? `clicked ${target}`
                : op === 'type'
                  ? `typed into ${target}`
                  : `submitted the form (${target})`;
            setCard(cardId, { content: `Approved — ${done}.`, error: false });
            logEvent(`Browsed ${op} ok: ${ref} on ${host}`);
            const img = res.screenshot ? dataUrlToImagePart(res.screenshot) : null;
            return {
              result: {
                ok: true,
                action: op,
                summary: res.summary || done,
                url: res.url,
                title: res.title,
                snapshot: res.snapshot,
                text: res.text,
              },
              isError: false,
              images: img ? [img] : [],
            };
          }
          const blocked = res.code === 'BLOCKED' || res.code === 'DOMAIN_NOT_ALLOWED';
          let cardText: string;
          if (res.offline) {
            cardText = `Approved — couldn't ${op}: couldn't reach the local Web Bridge, so nothing happened. Start it with "${WEB_START_HINT}" and try again.`;
            logEvent(`Browsing ${op} failed: Web Bridge unreachable`);
          } else if (blocked) {
            cardText = `Approved — blocked: ${res.error}`;
            logEvent(`Browsing ${op} blocked: ${res.error}`);
          } else {
            cardText = `Approved — couldn't ${op}: ${res.error}`;
            logEvent(`Browsing ${op} failed: ${res.error}`);
          }
          setCard(cardId, { content: cardText, error: true });
          return {
            result: { ok: false, blocked: blocked || undefined, error: failureText(res) },
            isError: true,
            images: [],
          };
        };

        try {
          let finalText = '';
          let executed = 0;

          for (;;) {
            if (ac.signal.aborted) throw abortError();
            // The bubble is created lazily on the first streamed delta of this step.
            const step: { bubble: { id: string; text: string } | null } = { bubble: null };
            const result: StreamChatResult = await streamChat(
              {
                settings: settingsNow,
                system,
                messages: agentMessages,
                temperature,
                signal: ac.signal,
                tools: BROWSING_TOOLS,
                onNotice: (notice) => {
                  if (owns()) logEvent(notice);
                },
              },
              (delta) => {
                if (!owns() || !delta) return;
                if (!step.bubble) {
                  const nb = { id: uid(), text: '' };
                  step.bubble = nb;
                  setMessages((prev) => [
                    ...prev,
                    { id: nb.id, role: 'assistant', content: '', streaming: true },
                  ]);
                  setStatus('speaking');
                }
                const cur = step.bubble;
                cur.text += delta;
                setMessages((prev) =>
                  prev.map((m) => (m.id === cur.id ? { ...m, content: m.content + delta } : m)),
                );
              },
            );
            if (ac.signal.aborted) throw abortError();

            const bubble = step.bubble as { id: string; text: string } | null;
            if (bubble) {
              const fullStepText = result.text || bubble.text;
              if (!fullStepText.trim()) {
                setMessages((prev) => prev.filter((m) => m.id !== bubble.id));
              } else {
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === bubble.id ? { ...m, streaming: false, content: fullStepText } : m,
                  ),
                );
              }
            }

            if (result.toolCalls.length === 0) {
              finalText = bubble ? result.text || bubble.text : result.text;
              logEvent(`Reply from ${result.provider.label}`);
              break;
            }

            // Record the assistant's tool-call turn for the next model step.
            const assistantParts: MessagePart[] = [];
            if (result.text.trim()) assistantParts.push({ type: 'text', text: result.text });
            for (const call of result.toolCalls) {
              assistantParts.push({
                type: 'tool-call',
                id: call.id,
                name: call.name,
                args: call.args ?? {},
                ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
              });
            }
            agentMessages.push({ role: 'assistant', parts: assistantParts });
            setStatus('thinking');

            const toolParts: MessagePart[] = [];
            const imageParts: MessagePart[] = [];
            let hitLimit = false;
            for (const call of result.toolCalls) {
              if (executed >= settingsNow.webStepLimit) {
                hitLimit = true;
                break;
              }
              executed += 1;
              const outcome = await runTool(call);
              if (!outcome) throw abortError();
              toolParts.push({
                type: 'tool-result',
                id: call.id,
                name: call.name,
                result: outcome.result,
                isError: outcome.isError || undefined,
              });
              imageParts.push(...outcome.images);
            }
            if (hitLimit) {
              const note = `I stopped after ${settingsNow.webStepLimit} browsing steps (the limit) before finishing. Ask me to continue if you want me to keep going.`;
              setMessages((prev) => [
                ...prev,
                { id: uid(), role: 'assistant', content: note },
              ]);
              logEvent(`Browsing stopped: step limit (${settingsNow.webStepLimit}) reached`);
              finalText = note;
              break;
            }
            agentMessages.push({ role: 'user', parts: [...toolParts, ...imageParts] });
          }

          const current = cleanup();
          if (!current) return;
          if (finalText) {
            const token = ++ttsTokenRef.current;
            const spoke =
              settingsRef.current.speak &&
              speak(finalText, {
                pitch: personaNow.voice.pitch,
                rate: personaNow.voice.rate,
                onEnd: () => {
                  if (ttsTokenRef.current === token) setStatus('idle');
                },
              });
            if (spoke) setStatus('speaking');
            else setStatus('idle');
          } else {
            setStatus('idle');
          }
        } catch (err) {
          const current = cleanup();
          if (isAbortError(err)) {
            setMessages((prev) =>
              prev.flatMap((m) => {
                if (m.streaming) {
                  return m.content.trim() ? [{ ...m, streaming: false }] : [];
                }
                if (m.tool && m.tool.status === 'running') {
                  return [
                    {
                      ...m,
                      tool: { ...m.tool, status: 'blocked' as const, summary: 'Stopped before it finished.' },
                    },
                  ];
                }
                return [m];
              }),
            );
            if (current) setStatus('idle');
            return;
          }
          if (!current) return;
          const msg = errorMessage(err);
          setMessages((prev) => [
            ...prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
            { id: uid(), role: 'assistant', content: msg, error: true },
          ]);
          logEvent(`Error: ${msg}`);
          setStatus('idle');
        }
      })();
    },
    [cancelSpeech, finishAction, logEvent, toast, waitForWebApproval],
  );
  sendRef.current = send;

  const approve = useCallback(
    (id: string, ok: boolean) => {
      const item = messagesRef.current.find((m) => m.id === id);
      if (!item?.approval || item.approval.status !== 'pending') return;
      if (item.approval.web) {
        const pending = webApprovalRef.current;
        if (!pending || pending.id !== id) return;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === id && m.approval
              ? { ...m, approval: { ...m.approval, status: ok ? 'approved' : 'denied' } }
              : m,
          ),
        );
        pending.resolve(ok);
        return;
      }
      const app = item.approval.app;
      const action = item.approval.action;
      if (!ok) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === id && m.approval
              ? {
                  ...m,
                  content: `${m.content} Denied. I won't touch anything.`,
                  approval: { ...m.approval, status: 'denied' },
                }
              : m,
          ),
        );
        logEvent(`Open ${app} denied`);
        return;
      }
      setMessages((prev) =>
        prev.map((m) =>
          m.id === id && m.approval
            ? {
                ...m,
                content: `Approved — launching ${app}…`,
                approval: { ...m.approval, status: 'approved' },
              }
            : m,
        ),
      );
      if (!action) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === id
              ? { ...m, content: `Approved — but I don't have a bridge action for ${app}, so nothing was opened.` }
              : m,
          ),
        );
        logEvent(`Open ${app} approved (no action)`);
        return;
      }
      logEvent(`Open ${app} approved`);
      void finishAction(id, action, app, action.replace(/^open_/, ''), 'Approved — ');
    },
    [finishAction, logEvent],
  );

  /* ---------- memory ---------- */
  const addMemory = useCallback(
    (raw: string) => {
      const text = raw.trim();
      if (!text) return;
      if (memoryRef.current.includes(text)) {
        toast('Already remembered');
        return;
      }
      setMemory((prev) => [...prev, text]);
      logEvent(`Remembered: ${text}`);
    },
    [logEvent, toast],
  );

  const forgetMemory = useCallback(
    (index: number) => {
      const m = memoryRef.current[index];
      if (m === undefined) return;
      setMemory((prev) => prev.filter((_, i) => i !== index));
      logEvent(`Forgot: ${m}`);
    },
    [logEvent],
  );

  /* ---------- persona ---------- */
  const setPersona = useCallback(
    (id: PersonaId) => {
      if (personaRef.current.id === id) return;
      cancelSpeech();
      abortStream();
      const session = sttRef.current;
      if (session) {
        session.abort();
        sttRef.current = null;
        listeningRef.current = false;
        setListening(false);
        setInterim('');
      }
      setPersonaId(id);
      setMessages([{ id: uid(), role: 'assistant', content: PERSONAS[id].greeting }]);
      setStatus('idle');
      logEvent(`Persona: ${PERSONAS[id].name}`);
    },
    [abortStream, cancelSpeech, logEvent],
  );

  /* ---------- push-to-talk (real microphone) ---------- */
  const startMic = useCallback(() => {
    if (listeningRef.current || isStreamingRef.current) return;
    cancelSpeech();
    const session = startRecognition({
      onUpdate: (text) => setInterim(text),
      onDone: (text) => {
        sttRef.current = null;
        listeningRef.current = false;
        setListening(false);
        setInterim('');
        if (text) sendRef.current(text);
        else setStatus('idle');
      },
      onError: (msg) => {
        toast(msg);
        logEvent(`Mic error: ${msg}`);
      },
    });
    if (!session) {
      toast(
        speechRecognitionAvailable()
          ? "Couldn't start speech recognition. Try again."
          : "This browser can't listen. Use Chrome or Edge on desktop, or type below.",
      );
      setStatus('idle');
      return;
    }
    sttRef.current = session;
    listeningRef.current = true;
    setListening(true);
    setStatus('listening');
    logEvent('Mic on');
  }, [cancelSpeech, logEvent, toast]);
  startMicRef.current = startMic;

  const stopMic = useCallback(() => {
    sttRef.current?.stop();
  }, []);
  stopMicRef.current = stopMic;

  /* ---------- screen share (real getDisplayMedia) ---------- */
  const stopShareInternal = useCallback(() => {
    const stream = screenStreamRef.current;
    if (!stream) return;
    screenStreamRef.current = null;
    stopStream(stream);
    setScreenStream(null);
    logEvent('Screen share off');
  }, [logEvent]);

  const toggleShare = useCallback(() => {
    if (screenStreamRef.current) {
      stopShareInternal();
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      toast("Screen sharing isn't supported in this browser.");
      return;
    }
    void (async () => {
      try {
        const stream = await requestScreenShare();
        screenStreamRef.current = stream;
        setScreenStream(stream);
        logEvent('Screen share on');
        const track = stream.getVideoTracks()[0];
        track?.addEventListener('ended', () => {
          if (screenStreamRef.current === stream) stopShareInternal();
        });
      } catch (err) {
        // The user closing the browser's picker is not an error worth showing.
        if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
          return;
        }
        toast(err instanceof Error ? err.message : "Couldn't start screen sharing.");
      }
    })();
  }, [logEvent, stopShareInternal, toast]);

  /* ---------- stop everything ---------- */
  const stopAll = useCallback(() => {
    cancelSpeech();
    abortStream();
    const session = sttRef.current;
    if (session) {
      session.abort();
      sttRef.current = null;
      listeningRef.current = false;
      setListening(false);
      setInterim('');
    }
    stopShareInternal();
    setStatus('idle');
    logEvent('Everything stopped');
  }, [abortStream, cancelSpeech, logEvent, stopShareInternal]);

  /* ---------- pop-out window (Document Picture-in-Picture) ---------- */
  const togglePip = useCallback(() => {
    const cur = pipRef.current;
    if (cur) {
      try {
        cur.win.close();
      } catch {
        /* ignore */
      }
      return;
    }
    const dpip = window.documentPictureInPicture;
    if (!dpip) {
      toast('Pop out needs Chrome or Edge 116+, opened from a normal page.');
      return;
    }
    void (async () => {
      try {
        const size = settingsRef.current.size;
        const win = await dpip.requestWindow({ width: size, height: size + 40 });
        // Bring styles + web fonts across to the new window.
        document.head
          .querySelectorAll('link[rel="stylesheet"], style')
          .forEach((node) => win.document.head.appendChild(node.cloneNode(true)));
        win.document.documentElement.style.cssText =
          document.documentElement.style.cssText;
        win.document.documentElement.dataset.perf = settingsRef.current.perf;
        win.document.title = document.title;
        win.document.body.className = 'pip';
        const root = win.document.createElement('div');
        root.id = 'pip-root';
        win.document.body.appendChild(root);

        const entry: PipState = { win, root };
        pipRef.current = entry;
        setPip(entry);
        logEvent('Popped out');

        win.addEventListener('pagehide', () => {
          if (pipRef.current !== entry) return;
          pipRef.current = null;
          setPip(null);
          logEvent('Pop-out closed');
        });
      } catch {
        toast("Couldn't open the pop-out. Click the button again.");
      }
    })();
  }, [logEvent, toast]);

  /* ---------- focus scene (fullscreen) ---------- */
  const toggleFocus = useCallback(() => {
    if (pipRef.current) {
      toast('Close the pop-out first to use the focus scene.');
      return;
    }
    const el = stageRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
      return;
    }
    if (el.requestFullscreen) {
      el.requestFullscreen().catch(() => toast('Full screen was blocked.'));
    } else {
      toast('Full screen is not supported in this browser.');
    }
  }, [toast]);

  /* ---------- global push-to-talk listeners ---------- */
  const handlePttDown = useCallback((e: KeyboardEvent) => {
    if (e.code === settingsRef.current.ptt && !e.repeat && !isTypingTarget(e.target)) {
      e.preventDefault();
      startMicRef.current();
    }
  }, []);

  const handlePttUp = useCallback((e: KeyboardEvent) => {
    if (e.code === settingsRef.current.ptt) stopMicRef.current();
  }, []);

  useEffect(() => {
    window.addEventListener('keydown', handlePttDown);
    window.addEventListener('keyup', handlePttUp);
    const pointerUp = () => stopMicRef.current();
    window.addEventListener('mouseup', pointerUp);
    window.addEventListener('touchend', pointerUp);
    return () => {
      window.removeEventListener('keydown', handlePttDown);
      window.removeEventListener('keyup', handlePttUp);
      window.removeEventListener('mouseup', pointerUp);
      window.removeEventListener('touchend', pointerUp);
    };
  }, [handlePttDown, handlePttUp]);

  // Same push-to-talk keys inside the pop-out window.
  useEffect(() => {
    if (!pip) return;
    const win = pip.win;
    const down = (e: KeyboardEvent) => handlePttDown(e);
    const up = (e: KeyboardEvent) => handlePttUp(e);
    win.addEventListener('keydown', down);
    win.addEventListener('keyup', up);
    return () => {
      win.removeEventListener('keydown', down);
      win.removeEventListener('keyup', up);
    };
  }, [pip, handlePttDown, handlePttUp]);

  /* ---------- auto-stop timer ---------- */
  const sharing = screenStream !== null;
  useEffect(() => {
    if (!settings.autoOff || (!listening && !sharing)) return;
    const timer = window.setTimeout(() => {
      stopAll();
      toast('Auto-stopped mic and screen');
    }, settings.autoOff * 60_000);
    return () => window.clearTimeout(timer);
  }, [settings.autoOff, listening, sharing, stopAll, toast]);

  /* ---------- cleanup on unmount ---------- */
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      sttRef.current?.abort();
      stopStream(screenStreamRef.current);
      stopSpeaking();
      window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const value: AppContextValue = {
    settings,
    updateSettings,
    replaceSettings,
    resetSettings,
    persona,
    setPersona,
    page,
    setPage,
    status,
    interim,
    messages,
    isStreaming,
    send,
    approve,
    events,
    logEvent,
    memory,
    addMemory,
    forgetMemory,
    toast,
    listening,
    sttSupported: speechRecognitionAvailable(),
    startMic,
    stopMic,
    sharing,
    screenStream,
    screenVideoRef,
    screenSupported:
      typeof navigator !== 'undefined' &&
      !!navigator.mediaDevices &&
      typeof navigator.mediaDevices.getDisplayMedia === 'function',
    toggleShare,
    stopAll,
    pip,
    togglePip,
    stageRef,
    toggleFocus,
  };

  return (
    <Ctx.Provider value={value}>
      {children}
      {toastMsg ? (
        <div id="toast" role="status">
          {toastMsg}
        </div>
      ) : null}
    </Ctx.Provider>
  );
}
