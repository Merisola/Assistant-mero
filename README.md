# Ultron

A personal desktop AI companion with two switchable personas — **Dani** (your
friend: direct, playful, calls out your excuses) and **Mero** (your assistant:
crisp, organized, keeps you on track).

Migrated from a single-file HTML prototype (`reference/dani-companion.html`)
to **Vite + React + TypeScript**, with the simulated features replaced by real
ones.

## Quick start

```bash
npm install
npm run dev      # http://localhost:5173
```

A Gemini key can be configured in `.env.local` (`VITE_GEMINI_API_KEY`), so
chat works out of the box. You can also paste any provider key in
**Settings → AI provider** (stored only in this browser).

```bash
npm run build    # type-check + production build into dist/
npm run preview  # serve the production build
npm run lint     # type-check only
```

## Deploy to Vercel

Import this repository as a Vite project. The build command is `npm run build`
and the output directory is `dist`. Configure these **server-side** environment
variables in Vercel for each deployment environment:

- `GEMINI_API_KEY`, `OPENAI_API_KEY`, and/or `ANTHROPIC_API_KEY`.
- `ULTRON_ACCESS_KEY`: a long random shared access key. Enter it in Settings.
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`: an Upstash Redis
  REST endpoint and token for the shared access limiter.

The proxy refuses requests if its access key or limiter is missing or if the
limiter is unreachable. It allows 20 attempts per address per ten minutes;
successful requests also count. The access key is stored in browser localStorage,
not exported settings. A provider key pasted in Settings takes precedence and is
sent directly to that provider. Never set `VITE_*_API_KEY` on Vercel: Vite would
embed it in the public bundle and the build guard rejects it. Do not set bridge
tokens on Vercel. Local bridges only work from localhost; the hosted app does not
contact them. Voice and screen sharing remain subject to browser permissions.

**Billing:** configure a spending cap or usage quota independently in each provider's
billing console. This application does not enforce a monetary cap, and provider
budget alerts may not be hard limits. Verify each provider's actual limit behavior
before enabling paid keys. The access limiter is not a spending cap. Protect all
deployments with Vercel Authentication for additional access control. Vercel's
function request-size limit can affect long chats with images.

## What's real

- **Live AI chat** — streaming replies from Gemini (default: `gemini-3.5-flash-lite`),
  OpenAI, or Anthropic. Provider, key, and model are editable in Settings with a
  **Test connection** button. Persona + tone sliders + memory shape the system
  prompt. If the model returns 429/5xx or the network blips, Ultron retries once
  with a short backoff, then falls back to a secondary model (e.g.
  `gemini-3.1-flash-lite`) and logs the switch in Activity.
- **Real voice in** — hold `Space` (or `V`) to talk; the browser's Web Speech
  API transcribes your microphone. Interim text shows on the stage. Best in
  Chrome/Edge desktop.
- **Real voice out** — replies are spoken with `speechSynthesis` (toggle in
  Settings).
- **Real screen share** — `getDisplayMedia` picks a real screen/window, shows a
  live preview, and attaches one current frame (downscaled to 720 px, JPEG 0.7)
  to each message you send (vision input) while sharing. When a frame is
  attached, the system prompt tells the model to ground its answer in what is
  actually legible and say "unclear" rather than guess.
- **Real desktop actions (local)** — with the Action Bridge running on your
  machine, approved "Open Calculator" / "Open Notepad" / "Open File Explorer" /
  "Open Downloads" requests launch the real app. See below.
- **Full browsing agent (local)** — with the Web Bridge running, Ultron can open
  allowlisted pages with Playwright, read them, and click / type / submit through
  approval cards with a hard denylist. See below.
- **Persistent memory** — memory chips persist in `localStorage` and are added
  to the prompt. Add or forget any.
- **Settings & backup** — themes, accent, fonts, backgrounds, blur/dim/radius,
  perf modes, pop-out size, export/import JSON (never exports API keys).

## Personal sources and standing rules — Context Bridge

The optional Context Bridge exposes read tools for Markdown notes,
Markdown checklist tasks, a Google Calendar secret ICS feed, and aggregate CSV
finances, plus an opt-in tool for saving new local Markdown drafts. It runs locally and does not implement an MCP transport. Install the
root dependencies, configure the sources you want in `.env.local`, and run:

```bash
node bridge/context/server.mjs
```

The bridge listens on `127.0.0.1:8767` and requires a token. It uses
`CONTEXT_BRIDGE_TOKEN`, `VITE_CONTEXT_BRIDGE_TOKEN`, or
`VITE_ACTION_BRIDGE_TOKEN`, in that order. The browser uses
`VITE_CONTEXT_BRIDGE_TOKEN` or `VITE_ACTION_BRIDGE_TOKEN`; if a server-side
override is set it must match. Like the other bridges, this token prevents
cross-origin requests, not access by other local processes. Do not expose the
bridge to the network.

Set `CONTEXT_NOTES_DIR` to a Markdown directory, `CONTEXT_TASKS_FILE` to a
Markdown checklist (`- [ ] task`), `CONTEXT_FINANCE_CSV` to a CSV file, and
`CONTEXT_CALENDAR_ICS_URL` to the secret Google Calendar HTTPS ICS address.
Paths can be absolute or relative to the repository. Unconfigured sources are
not exposed as tools. A configured status does not prove a file or feed works.
Keep these files outside the repository or explicitly gitignore them. Never
share or commit the secret ICS URL: anyone holding it may read the calendar.
Calendar queries use UTC date boundaries, return events starting within the
range, expand recurrence, and are limited to 31 days and 200 events. Calendar
authentication and refresh depend on Google; a revoked URL must be replaced.

Finance CSVs must have `date,amount,currency` headers: ISO `YYYY-MM-DD`, a
signed decimal (negative expense, positive income), and a three-letter currency
code. Other columns are ignored. Only month-and-currency aggregates are sent to
the AI, never raw transactions or account numbers. Currency totals are not
converted. Review exports before use; this is not financial advice.

Settings → **Context & rules** edits `context/user-context.json`; use
`context/user-context.example.json` as the template. The file is gitignored.
The last successfully loaded or saved context is also cached in browser
localStorage for offline prompt use. It is sent to the selected AI provider on
each chat turn; tool results are also sent to that provider when read. Avoid
putting secrets in context. Clearing browser storage removes the cache, not the
file. Rules are preferences, not a substitute for enforcement: the bridge
enforces `read_notes`, `read_tasks`, `read_calendar`, and `read_finance` using
`permissions.withoutAsking`, `askFirst`, and `never`. `never` and `askFirst`
block operations; interactive approvals are deferred. Existing
web and desktop safeguards remain separate.

To allow saving reports or research as new local Markdown files, create a dedicated
directory outside the repository, set `CONTEXT_DRAFTS_DIR` to it, and add
`draft_notes` to `permissions.withoutAsking` in Settings → Context & rules. The
permission is off by default; `never` or `askFirst` overrides it and blocks the
operation. The bridge generates unique filenames, never overwrites existing files,
and returns the saved path. Drafts are local files, not sent messages. Their
contents and tool results are sent to the selected AI provider during the turn.

Try “List my open tasks and find notes about my project”, then ask for calendar
events or an explicit monthly finance summary. Source failures are reported,
not simulated. Test with `node --test bridge/context/*.test.mjs`.

## Real desktop actions — Action Bridge

A web page can't launch native apps on its own, so Ultron ships a tiny local
helper: a Python 3.13 **stdlib-only** HTTP server that listens on
`127.0.0.1:8765` and only runs a fixed allowlist of actions.

```bash
python bridge/action_bridge.py   # leave it running, then use the app
```

1. Ask for something like "Open Calculator" or "Open Notepad".
2. If **Ask before opening apps** is on (default), an approval card appears.
   Click **Approve** and the browser asks the bridge to run that allowlisted
   action id. You'll see `Approved — Calculator launched.` and Activity logs
   `launched: calculator`. With approvals off, allowlisted requests launch
   directly.
3. Anything not on the allowlist (e.g. "Open Chrome", "Open cmd", "Open
   Terminal") gets an immediate honest refusal listing what the bridge can
   open — no approval card, nothing launched.
4. If the bridge isn't running or refuses, the card/reply says so honestly
   (`…couldn't open Calculator: … run "python bridge/action_bridge.py"`) and
   Activity records the failure. Nothing is faked.

**Allowlist (fixed argv, no shell, no AI/user text):** Calculator
(`calc.exe`), Notepad (`notepad.exe`), File Explorer (`explorer.exe`),
Downloads folder (`explorer.exe %USERPROFILE%\Downloads`), plus one optional
custom script configured bridge-side via `ACTION_BRIDGE_CUSTOM_SCRIPT` in
`.env.local` (a `.py`, `.bat`/`.cmd`, or `.exe` path; unknown/missing → 403).

**Security model:** loopback bind only, `Host` must be loopback, non-allowlisted
`Origin` headers get 403, `X-Action-Token` header checked with constant-time
compare, JSON body limited to 4 KB. The token (`VITE_ACTION_BRIDGE_TOKEN`) is
compiled into the client bundle, so it is CSRF protection against other
websites — **not** a secret hidden from local files or processes.

## Full browsing agent — Web Bridge

For "look something up" / "check this page" / "fill that in" requests, Ultron
ships a local Node + Playwright bridge (`bridge/web/server.mjs`) on
`127.0.0.1:8766`. The AI never touches the network or your own browser: it calls
tools, and the bridge executes them in a fresh, isolated Playwright context.

```bash
npm install --prefix bridge/web      # one-time (Playwright library)
# optional: npx playwright install chromium — otherwise it uses installed Chrome/Edge
npm start --prefix bridge/web        # leave running; loopback only
```

1. Ask something like "Browse https://example.com and tell me what's on it" or
   "Check https://en.wikipedia.org/wiki/Playwright and summarize the intro".
   The model calls `browse_page`; you'll see a trace card with the page title and
   a screenshot, and the reply is grounded in the snapshot/text the bridge read.
2. For `click_element`, `type_text`, and `submit_form`, an approval card appears
   with the exact target and host. **Approve** → the guarded action runs through
   the bridge and the card reports the real result (`Approved — clicked …`).
   **Deny** → nothing happens and the model is told to ask what you want instead.
   `go_back` is read-only navigation and needs no approval.
3. Hard-blocked actions are refused server-side **even if approved**: typing into
   password/payment fields, submitting login/password or payment forms, clicking
   payments/purchases, account deletion or destructive actions, and executable
   downloads. The card shows `Approved — blocked: …` and nothing is executed.
4. Domains not on the allowlist are refused (default list: `example.com`,
   `wikipedia.org`, `wikimedia.org`, `developer.mozilla.org`, `docs.python.org`,
   `nodejs.org`; subdomains included). Set `WEB_BRIDGE_ALLOWLIST` in `.env.local`
   to change it; empty means deny everything.
5. Each user turn is capped at 8 browsing tool steps. If the model still wants
   more, Ultron stops and says so honestly (no silent infinite loops). **Stop
   everything** aborts the run and resolves any pending approval card as stopped.

**Web Bridge security:** loopback bind only, same `Host`/`Origin`/token/body-limit
checks as the Action Bridge (token reuses `VITE_ACTION_BRIDGE_TOKEN` unless you set
`VITE_WEB_BRIDGE_TOKEN`). Every network request the Playwright browser makes —
top-level, redirects, iframes, XHR, subresources, WebSockets — is routed through an
allowlist check; non-allowlisted hosts are aborted. Fresh context (no logins or
cookies from your browser), downloads cancelled and refused, dialogs dismissed,
service workers blocked, only `http(s)` URLs, no embedded credentials.
`WEB_BRIDGE_HEADLESS=false` shows the bridge browser for debugging.

### CDP mode — drive a real Chrome window

With `WEB_BRIDGE_CDP=true`, the bridge instead attaches over the Chrome DevTools
Protocol to a real Google Chrome you start yourself:

```bat
bridge\launch_cdp.cmd
```

The launcher opens Chrome with `--remote-debugging-port=9222` and a dedicated
`--user-data-dir` (`%LOCALAPPDATA%\Ultron\cdp-profile` by default). Chrome 136+
ignores remote-debugging switches on the default profile, so this is a dedicated
profile — **not** your currently-open Chrome session. Sign in to the sites you
allowlist once in that window; the login persists there.

Set `WEB_BRIDGE_CDP=true` in `.env.local` (or the environment) and start the
bridge as usual. `WEB_BRIDGE_CDP_ENDPOINT` overrides the default
`http://127.0.0.1:9222` (loopback URLs only). The bridge attaches lazily on the
first browse; the right rail shows `online — CDP attached to Chrome` once it has.

- Only tabs the bridge opens are driven; your own tabs in that profile are left
  alone. Allowlist routing is page-scoped to those tabs, and the URL host is
  checked after every navigation/action.
- Approval cards and the server-side hard denylist are identical to launch mode.
- `POST /close` detaches and leaves Chrome running.
- Service workers are not blocked in CDP mode and a real browser has a bigger
  blast radius — keep unrelated sensitive logins out of the dedicated profile.
- If Chrome was already open on that profile without the debug flag, close that
  window and run `launch_cdp.cmd` again.

## Honest limitations

- Browser APIs that need real hardware or user interaction (microphone speech
  recognition, speech synthesis, screen picker, Document Picture-in-Picture,
  fullscreen) can't be exercised in headless automated tests; they work in
  Chrome/Edge desktop but were only verified by hand/code path.
- No arbitrary app launching, shell commands, or OS control beyond the allowlist
  above. Only fixed "open <app>" requests open apps through the Action Bridge,
  and only after approval unless you turn approvals off.
- The browsing agent only reads/screenshots pages and performs guarded
  click/type/submit/back steps. In launch mode it runs in an isolated bridge
  browser and cannot see your own browser tabs, logins, or cookies. In CDP mode
  it drives a dedicated-profile Chrome you start with `launch_cdp.cmd` (not
  Chrome's default profile session), and non-allowlisted domains/requests are
  still blocked. Tool calling was verified live with Gemini; the OpenAI and
  Anthropic tool adapters are implemented and type-checked but untested in this
  repo.
- Popping out / screen share / push-to-talk behave per browser; Chromium-based
  desktop browsers are the target.

## Keyboard & pop-out

- **Push-to-talk:** hold `Space` (or `V`, configurable in Settings); release to send.
- **Pop out:** moves the orb into a Document Picture-in-Picture window
  (Chrome/Edge 116+); push-to-talk works there too.
- **Focus scene:** fullscreen the stage.

## Notes

- API keys are stored in `.env.local` (gitignored) or localStorage when pasted
  in the UI. `VITE_*` variables are compiled into the client bundle — fine for a
  personal local app; use a server proxy for public deployments.
- The Action Bridge token (`VITE_ACTION_BRIDGE_TOKEN`) is the same story: it's
  visible to anyone who can read your local app bundle, and exists to stop
  random websites from calling the loopback bridge. Keep the bridge bound to
  127.0.0.1 and don't port-forward it.
- `ACTION_BRIDGE_CUSTOM_SCRIPT` has no `VITE_` prefix and is read only by the
  bridge process, never shipped to the browser.
- The Web Bridge token reuses `VITE_ACTION_BRIDGE_TOKEN` (or
  `VITE_WEB_BRIDGE_TOKEN`); `WEB_BRIDGE_ALLOWLIST`, `WEB_BRIDGE_PORT`,
  `WEB_BRIDGE_HEADLESS`, `WEB_BRIDGE_BROWSER`, `WEB_BRIDGE_CDP`, and
  `WEB_BRIDGE_CDP_ENDPOINT` are bridge-side only (no `VITE_` prefix) and never
  shipped to the browser.
- Gemini `AQ.` keys (the new AI Studio format) must be sent via the
  `x-goog-api-key` header; the adapter does this.
- AI replies retry once on 429/5xx/network errors, then fall back to a
  secondary model (`gemini-3.1-flash-lite` for Gemini). A fallback only happens
  before any text has streamed, so replies are never stitched across models.
- See `AGENTS.md` for architecture notes and conventions.
