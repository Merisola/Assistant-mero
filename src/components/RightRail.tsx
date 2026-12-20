import { useEffect, useState, type FormEvent } from 'react';
import { providerFor } from '../ai/client';
import { keyFor, modelFor } from '../config/presets';
import { bridgeHealth } from '../features/actions';
import { contextHealth } from '../features/context';
import { webBridgeHealth, WEB_CDP_HINT } from '../features/browse';
import { useUltron } from '../state/AppContext';
import { hosted, proxyAccessKey, proxyProviders } from '../ai/serverProxy';

export function RightRail() {
  const {
    screenStream,
    screenVideoRef,
    sharing,
    toggleShare,
    screenSupported,
    memory,
    addMemory,
    forgetMemory,
    settings,
  } = useUltron();
  const [memText, setMemText] = useState('');
  const [serverReady, setServerReady] = useState(false);
  const [accessKey, setAccessKey] = useState(proxyAccessKey);
  useEffect(() => { if (hosted) void proxyProviders().then((p) => setServerReady(!!p?.[settings.provider])); }, [settings.provider]);
  useEffect(() => { const update = () => setAccessKey(proxyAccessKey()); window.addEventListener('ultron-proxy-change', update); return () => window.removeEventListener('ultron-proxy-change', update); }, []);
  const [bridge, setBridge] = useState<'checking' | 'online' | 'offline'>('checking');
  const [contextBridge, setContextBridge] = useState<'checking' | 'online' | 'offline'>('checking');
  const [webBridge, setWebBridge] = useState<{
    state: 'checking' | 'online' | 'offline';
    allowlist: string[];
    cdp: { enabled: boolean; attached: boolean; available: boolean; endpoint: string };
  }>({
    state: 'checking',
    allowlist: [],
    cdp: { enabled: false, attached: false, available: false, endpoint: '' },
  });

  useEffect(() => {
    let alive = true;
    const check = () => {
      void bridgeHealth().then((ok) => {
        if (alive) setBridge(ok ? 'online' : 'offline');
      });
      void contextHealth().then(() => { if (alive) setContextBridge('online'); }).catch(() => { if (alive) setContextBridge('offline'); });
      void webBridgeHealth().then((health) => {
        if (alive) {
          setWebBridge({
            state: health.ok ? 'online' : 'offline',
            allowlist: health.allowlist,
            cdp: health.cdp,
          });
        }
      });
    };
    check();
    const id = window.setInterval(check, 12000);
    window.addEventListener('focus', check);
    return () => {
      alive = false;
      window.clearInterval(id);
      window.removeEventListener('focus', check);
    };
  }, []);

  // Attach the real screen-share stream to the preview video.
  useEffect(() => {
    const v = screenVideoRef.current;
    if (!v) return;
    v.srcObject = screenStream;
    if (screenStream) void v.play().catch(() => {});
  }, [screenStream, screenVideoRef]);

  const submitMemory = (e: FormEvent) => {
    e.preventDefault();
    const t = memText.trim();
    if (!t) return;
    addMemory(t);
    setMemText('');
  };

  const provider = providerFor(settings.provider);
  const hasKey = !!keyFor(settings);

  const allowCount = webBridge.allowlist.length;
  const allowSummary = allowCount
    ? `${allowCount} domain${allowCount === 1 ? '' : 's'} allowlisted`
    : 'no domains allowlisted (all browsing refused)';
  const webBridgeTone =
    webBridge.state === 'online'
      ? webBridge.cdp.enabled && !webBridge.cdp.attached && !webBridge.cdp.available
        ? 'testres bad'
        : 'testres ok'
      : webBridge.state === 'offline'
        ? 'testres bad'
        : 'muted';
  const webBridgeText =
    webBridge.state === 'online'
      ? webBridge.cdp.enabled
        ? webBridge.cdp.attached
          ? `online — CDP attached to Chrome (${allowSummary})`
          : webBridge.cdp.available
            ? `online — CDP mode, Chrome is ready (${allowSummary})`
            : `online, waiting for Chrome — run "${WEB_CDP_HINT}"`
        : `online — ${allowSummary}`
      : webBridge.state === 'offline'
        ? 'offline — run "npm start --prefix bridge/web"'
        : 'checking…';

  return (
    <aside className="right">
      <div className="card">
        <h3>Show me your screen</h3>
        <div className={`scr${sharing ? ' on' : ''}`}>
          {sharing ? (
            <video ref={screenVideoRef} muted autoPlay playsInline aria-label="Live screen preview" />
          ) : (
            "Not sharing. I can't see anything."
          )}
        </div>
        {screenSupported ? (
          <button type="button" className="pri" style={{ width: '100%' }} onClick={toggleShare}>
            {sharing ? 'Stop sharing' : 'Share screen'}
          </button>
        ) : (
          <p>Screen sharing isn&apos;t supported in this browser.</p>
        )}
        <p className="muted" style={{ marginTop: 8 }}>
          {sharing
            ? 'Live. Each message you send includes one current frame for the AI to see.'
            : "Uses your browser's screen picker. Nothing is recorded or uploaded until you send a message."}
        </p>
      </div>

      <div className="card">
        <h3>What I know about you</h3>
        <p style={{ marginBottom: 8 }}>Tap × to make me forget one.</p>
        <div className="chips">
          {memory.map((m, i) => (
            <span className="chip" key={`${i}-${m}`}>
              {m}
              <button type="button" aria-label={`Forget: ${m}`} onClick={() => forgetMemory(i)}>
                ×
              </button>
            </span>
          ))}
          {memory.length === 0 ? <span className="muted">Nothing saved yet.</span> : null}
        </div>
        <form className="memadd" onSubmit={submitMemory}>
          <input
            value={memText}
            onChange={(e) => setMemText(e.target.value)}
            placeholder="Add something to remember"
            aria-label="Add a memory"
          />
          <button type="submit">Add</button>
        </form>
      </div>

      <div className="card">
        <h3>How it works</h3>
        <p>
          Replies come live from {provider.label} ({settings.model || modelFor(settings)}). Voice uses your
          browser&apos;s real microphone recognition and speech synthesis. Screen snapshots only leave your
          device when you send a message.
        </p>
        <p style={{ marginTop: 6 }}>
          {hasKey ? 'API key is ready.' : hosted && serverReady ? (accessKey ? 'Server key configured; access key entered.' : 'Server key configured — add the access key in Settings.') : 'No API key yet — add one in Settings.'}
        </p>
        {hosted ? <p>Local bridges only work from localhost.</p> : <>
        <p style={{ marginTop: 6 }}>
          Action Bridge:{' '}
          <span
            className={
              bridge === 'online' ? 'testres ok' : bridge === 'offline' ? 'testres bad' : 'muted'
            }
          >
            {bridge === 'online'
              ? 'online — approves launch real apps'
              : bridge === 'offline'
                ? 'offline — run "python bridge/action_bridge.py"'
                : 'checking…'}
          </span>
        </p>
        <p style={{ marginTop: 6 }}>
          Web Bridge: <span className={webBridgeTone}>{webBridgeText}</span>
        </p>
        <p style={{ marginTop: 6 }}>
          Context Bridge: <span className={contextBridge === 'online' ? 'testres ok' : contextBridge === 'offline' ? 'testres bad' : 'muted'}>{contextBridge === 'offline' ? 'offline — run "node bridge/context/server.mjs"' : contextBridge}</span>
        </p>
        </>}
      </div>
    </aside>
  );
}
