import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { hosted, proxyAccessKey, proxyProviders, setProxyAccessKey } from '../ai/serverProxy';
import { PROVIDER_LIST, providerFor, streamChat } from '../ai/client';
import {
  DEFAULT_MODELS,
  ENV_KEYS,
  THEME_IDS,
  THEME_LABELS,
  THEMES,
  keyFor,
} from '../config/presets';
import { errorMessage } from '../lib/text';
import { useUltron } from '../state/AppContext';
import type { BgName, FontName, PerfName, ProviderId } from '../types';
import { WebDomainSettings } from './WebDomains';
import { ContextSettings } from './ContextSettings';

interface TestResult {
  ok: boolean;
  msg: string;
}

export function SettingsPage() {
  const { page, settings, updateSettings, replaceSettings, resetSettings, toast, logEvent } =
    useUltron();
  const [testing, setTesting] = useState(false);
  const [accessKey, setAccessKey] = useState(proxyAccessKey);
  const [serverReady, setServerReady] = useState(false);
  useEffect(() => { if (hosted) void proxyProviders().then((p) => setServerReady(!!p?.[settings.provider])); }, [settings.provider]);
  const [result, setResult] = useState<TestResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const provider = providerFor(settings.provider);
  const envAvailable = !!ENV_KEYS[settings.provider];
  const accent = settings.accent || THEMES[settings.theme].ac;

  const testConnection = () => {
    const snapshot = settings;
    const p = providerFor(snapshot.provider);
    const apiKey = keyFor(snapshot);
    if (!apiKey && !(hosted && accessKey)) {
      setResult({
        ok: false,
        msg: hosted ? 'Add a provider key or deployment access key.' : `No API key. Paste one above or set ${p.envName} in .env.local.`,
      });
      return;
    }
    setTesting(true);
    setResult(null);
    void (async () => {
      try {
        const res = await streamChat(
          {
            settings: snapshot,
            system: 'You are a connection test. Reply with the single word OK.',
            messages: [{ role: 'user', parts: [{ type: 'text', text: 'ping' }] }],
          },
          () => {},
        );
        setResult({
          ok: true,
          msg: `Connected to ${res.provider.label} (${res.model})${res.usedFallback ? ' — fallback model' : ''}.`,
        });
      } catch (err) {
        setResult({ ok: false, msg: errorMessage(err) });
      } finally {
        setTesting(false);
      }
    })();
  };

  const exportSettings = () => {
    const safe: Record<string, unknown> = { ...settings };
    delete safe.apiKey;
    const blob = new Blob([JSON.stringify(safe, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ultron-settings.json';
    a.click();
    URL.revokeObjectURL(a.href);
    toast('Exported ultron-settings.json (no API key)');
    logEvent('Settings exported');
  };

  const importSettings = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed: unknown = JSON.parse(String(reader.result));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not a settings object');
        }
        const incoming = parsed as Partial<typeof settings>;
        const next = { ...settings, ...incoming };
        // Imported files never overwrite the local API key.
        next.apiKey = next.provider === settings.provider ? settings.apiKey : '';
        replaceSettings(next);
        setResult(null);
        toast('Settings imported');
        logEvent('Settings imported');
      } catch {
        toast("That file isn't a settings backup.");
      }
    };
    reader.readAsText(file);
  };

  const resetAll = () => {
    resetSettings();
    setResult(null);
    toast('Back to default');
    logEvent('Settings reset to default');
  };

  return (
    <section className={`page${page === 'set' ? ' show' : ''}`} id="set" aria-label="Settings">
      <div className="pwrap">
        <h2 style={{ fontSize: 24 }}>Settings</h2>
        <p className="muted">Changes apply instantly and are saved on this device.</p>

        <div className="card">
          <h3>AI provider</h3>
          <div className="set">
            <span>Provider</span>
            <select
              aria-label="AI provider"
              value={settings.provider}
              onChange={(e) => {
                updateSettings({ provider: e.target.value as ProviderId, apiKey: '', model: '' });
                setResult(null);
              }}
            >
              {PROVIDER_LIST.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
          <div className="set">
            <span>API key</span>
            <input
              type="password"
              aria-label="API key"
              name="ultron-api-key"
              autoComplete="off"
              spellCheck={false}
              value={settings.apiKey}
              placeholder={
                envAvailable ? `Using ${provider.envName} from .env.local` : `Paste your ${provider.label} key`
              }
              onChange={(e) => {
                updateSettings({ apiKey: e.target.value });
                setResult(null);
              }}
            />
          </div>
          <div className="set">
            <span>Model</span>
            <input
              type="text"
              aria-label="Model"
              spellCheck={false}
              value={settings.model}
              placeholder={DEFAULT_MODELS[settings.provider]}
              onChange={(e) => {
                updateSettings({ model: e.target.value });
                setResult(null);
              }}
            />
          </div>
          {hosted && <div className="set"><span>Deployment access key</span><input type="password" aria-label="Deployment access key" autoComplete="off" value={accessKey} onChange={(e) => { setAccessKey(e.target.value); setProxyAccessKey(e.target.value); }} /></div>}
          {hosted && <p className="muted">{serverReady ? 'Server key configured for this provider.' : 'Server key unavailable for this provider.'} A pasted provider key takes precedence over the server key. Access key is stored in this browser and is not exported.</p>}
          <p className="muted" style={{ marginTop: 8 }}>
            {!hosted && <>Leave the key blank to use <code>{provider.envName}</code> from <code>.env.local</code>. </>}A key
            typed here is stored only in this browser (localStorage) and is never exported.{' '}
            <a href={provider.docsUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--ac)' }}>
              Get a {provider.label} key
            </a>
          </p>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
            <button type="button" onClick={testConnection} disabled={testing}>
              {testing ? 'Testing…' : 'Test connection'}
            </button>
            {result ? <span className={`testres ${result.ok ? 'ok' : 'bad'}`}>{result.msg}</span> : null}
          </div>
        </div>

        <div className="card">
          <h3>Appearance</h3>
          <div className="set">
            <span>Color theme</span>
            <div className="sw">
              {THEME_IDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  className={settings.theme === k ? 'sel' : ''}
                  onClick={() => updateSettings({ theme: k, accent: '' })}
                >
                  <i style={{ background: THEMES[k].ac }} />
                  {THEME_LABELS[k]}
                </button>
              ))}
            </div>
          </div>
          <div className="set">
            <span>Accent color</span>
            <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="color"
                aria-label="Accent color"
                value={accent}
                onChange={(e) => updateSettings({ accent: e.target.value })}
              />
              <button type="button" onClick={() => updateSettings({ accent: '' })}>
                Reset
              </button>
            </span>
          </div>
          <div className="set">
            <span>Font</span>
            <select
              aria-label="Font"
              value={settings.font}
              onChange={(e) => updateSettings({ font: e.target.value as FontName })}
            >
              <option value="sans">Sans</option>
              <option value="serif">Serif</option>
              <option value="round">Rounded</option>
            </select>
          </div>
          <div className="set">
            <span>Background</span>
            <select
              aria-label="Background"
              value={settings.bg}
              onChange={(e) => updateSettings({ bg: e.target.value as BgName })}
            >
              <option value="glow">Glow</option>
              <option value="aurora">Aurora</option>
              <option value="particles">Particles (Full only)</option>
              <option value="plain">Plain</option>
            </select>
          </div>
          <div className="set">
            <span>Dim background</span>
            <input
              type="range"
              aria-label="Dim background"
              min={0}
              max={80}
              value={settings.dim}
              onChange={(e) => updateSettings({ dim: Number(e.target.value) })}
            />
          </div>
          <div className="set">
            <span>Panel blur</span>
            <input
              type="range"
              aria-label="Panel blur"
              min={0}
              max={20}
              value={settings.blur}
              onChange={(e) => updateSettings({ blur: Number(e.target.value) })}
            />
          </div>
          <div className="set">
            <span>Corner radius</span>
            <input
              type="range"
              aria-label="Corner radius"
              min={0}
              max={28}
              value={settings.radius}
              onChange={(e) => updateSettings({ radius: Number(e.target.value) })}
            />
          </div>
        </div>

        <div className="card">
          <h3>Performance</h3>
          <div className="set">
            <span>Visual level</span>
            <select
              aria-label="Visual level"
              value={settings.perf}
              onChange={(e) => updateSettings({ perf: e.target.value as PerfName })}
            >
              <option value="lite">Lite: 2D orb (easy on your laptop)</option>
              <option value="full">Full: 3D orb and particles</option>
              <option value="still">Still: no motion</option>
            </select>
          </div>
          <div className="set">
            <span>Frame rate (Full)</span>
            <select
              aria-label="Frame rate"
              value={String(settings.fps)}
              onChange={(e) => updateSettings({ fps: Number(e.target.value) })}
            >
              <option value="30">30 fps</option>
              <option value="60">60 fps</option>
            </select>
          </div>
        </div>

        <div className="card">
          <h3>Floating window</h3>
          <div className="set">
            <span>Pop-out size</span>
            <select
              aria-label="Pop-out size"
              value={String(settings.size)}
              onChange={(e) => updateSettings({ size: Number(e.target.value) })}
            >
              <option value="220">Small</option>
              <option value="280">Medium</option>
              <option value="340">Large</option>
            </select>
          </div>
          <p className="muted">
            Pop out needs Chrome or Edge 116+. It shows the orb on top of your other apps; hover it to reveal
            push-to-talk.
          </p>
        </div>

        <div className="card">
          <h3>Voice and sound</h3>
          <div className="set">
            <span>Push-to-talk key</span>
            <select
              aria-label="Push-to-talk key"
              value={settings.ptt}
              onChange={(e) => updateSettings({ ptt: e.target.value })}
            >
              <option value="Space">Space</option>
              <option value="KeyV">V</option>
            </select>
          </div>
          <div className="set">
            <span>Speak replies</span>
            <input
              type="checkbox"
              aria-label="Speak replies"
              checked={settings.speak}
              onChange={(e) => updateSettings({ speak: e.target.checked })}
            />
          </div>
          <div className="set">
            <span>Sound effects</span>
            <input
              type="checkbox"
              aria-label="Sound effects"
              checked={settings.sfx}
              onChange={(e) => updateSettings({ sfx: e.target.checked })}
            />
          </div>
        </div>

        <div className="card">
          <h3>Privacy and access</h3>
          <div className="set">
            <span>Tool actions per task</span>
            <input
              type="number"
              aria-label="Tool actions per task"
              min={1}
              max={100}
              value={settings.webStepLimit}
              onChange={(e) => {
                if (e.target.value) updateSettings({ webStepLimit: Math.min(100, Math.max(1, Math.round(Number(e.target.value)))) });
              }}
            />
          </div>
          <div className="set">
            <span>Ask before opening apps</span>
            <input
              type="checkbox"
              aria-label="Ask before opening apps"
              checked={settings.askApps}
              onChange={(e) => updateSettings({ askApps: e.target.checked })}
            />
          </div>
          <div className="set">
            <span>Auto-stop mic and screen after</span>
            <select
              aria-label="Auto-stop mic and screen after"
              value={String(settings.autoOff)}
              onChange={(e) => updateSettings({ autoOff: Number(e.target.value) })}
            >
              <option value="0">Never</option>
              <option value="5">5 minutes</option>
              <option value="15">15 minutes</option>
              <option value="60">1 hour</option>
            </select>
          </div>
          <p className="muted" style={{ marginTop: 6 }}>
            {hosted && <>Local bridges only work from localhost. </>}
            Approved actions go to the local Action Bridge (127.0.0.1) through a strict allowlist —
            Calculator, Notepad, File Explorer, Downloads folder, or one fixed custom script. If the
            bridge isn&apos;t running, nothing is opened and the card says so honestly.
          </p>
          <p className="muted" style={{ marginTop: 6 }}>
            Web browsing goes through the local Web Bridge (127.0.0.1:8766). New domains can request
            your approval. Approve once per task and site for clicks, typing and form submissions;
            approval expires when the reply finishes or is stopped. Actions remain visible and can be stopped.
            If the
            bridge isn&apos;t running, nothing happens and the card says so. Password/payment fields,
            login or payment form submits, payments/purchases, account deletion or destructive
            actions, and executable downloads are hard-blocked even if approved.
          </p>
          <p className="muted" style={{ marginTop: 6 }}>
            CDP mode (WEB_BRIDGE_CDP=true) attaches to Google Chrome launched with
            bridge\launch_cdp.cmd on a dedicated profile, so logins you make there persist for
            allowlisted sites. Approvals and the hard blocks above still apply, and keep unrelated
            sensitive logins out of that dedicated profile.
          </p>
        </div>

        <WebDomainSettings />
        <ContextSettings />
        <div className="card">
          <h3>Backup</h3>
          <p className="muted" style={{ marginBottom: 10 }}>
            Save your look and settings as a file. API keys are never included.
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="pri" onClick={exportSettings}>
              Export settings
            </button>
            <button type="button" onClick={() => fileRef.current?.click()}>
              Import settings
            </button>
            <button type="button" onClick={resetAll}>
              Reset to default
            </button>
          </div>
          <input
            ref={fileRef}
            type="file"
            id="file"
            accept=".json,application/json"
            hidden
            onChange={importSettings}
          />
        </div>
      </div>
    </section>
  );
}
