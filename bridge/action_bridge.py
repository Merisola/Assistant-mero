#!/usr/bin/env python3
"""Ultron Action Bridge — local-only helper for real desktop actions.

Runs an HTTP server strictly on 127.0.0.1 (never 0.0.0.0). After you approve an
action in the Ultron UI, the web app sends the allowlisted action id here and
this helper maps it to a fixed subprocess call. Raw user/AI text is NEVER
executed, and no shell string is ever built from request data.

Endpoints
  GET  /health  -> {"ok": true, ...}
  POST /run     -> {"action": "<id>"}   header: X-Action-Token

Config (read from .env.local in the repo root; real env vars override):
  VITE_ACTION_BRIDGE_TOKEN      shared token with the web app (required)
  ACTION_BRIDGE_CUSTOM_SCRIPT   fixed script for the "open_custom" action
  ACTION_BRIDGE_TOKEN           optional override for the shared token
  ACTION_BRIDGE_PORT            default 8765
"""

from __future__ import annotations

import hmac
import json
import os
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = ROOT / ".env.local"

ALLOWED_ORIGINS = {
    "http://localhost:5173",
    "http://localhost:4173",
    "http://127.0.0.1:5173",
    "http://127.0.0.1:4173",
}
ALLOWED_HOSTNAMES = {"127.0.0.1", "localhost"}
MAX_BODY_BYTES = 4096


def read_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    try:
        for raw in path.read_text(encoding="utf-8-sig").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            values[key.strip()] = value.strip().strip('"').strip("'")
    except OSError:
        pass
    return values


ENV_FILE_VALUES = read_env_file(ENV_FILE)


def setting(name: str, default: str = "") -> str:
    """Real environment variables win over .env.local."""
    return (os.environ.get(name) or ENV_FILE_VALUES.get(name) or default).strip()


TOKEN = setting("ACTION_BRIDGE_TOKEN") or setting("VITE_ACTION_BRIDGE_TOKEN")
PORT = int(setting("ACTION_BRIDGE_PORT", "8765") or "8765")
CUSTOM_SCRIPT = setting("ACTION_BRIDGE_CUSTOM_SCRIPT")

# Fixed allowlist: action id -> (display label, argv list). No shell=True,
# no user-controlled arguments. The client can only ever send one of these ids.
FIXED_ACTIONS: dict[str, tuple[str, list[str]]] = {
    "open_calculator": ("Calculator", ["calc.exe"]),
    "open_notepad": ("Notepad", ["notepad.exe"]),
    "open_explorer": ("File Explorer", ["explorer.exe"]),
    "open_downloads": ("Downloads", ["explorer.exe", str(Path.home() / "Downloads")]),
}


def resolve_custom_script() -> tuple[str, list[str], Path] | None:
    """Returns (label, argv, cwd) for the configured custom script, or None."""
    if not CUSTOM_SCRIPT:
        return None
    path = Path(CUSTOM_SCRIPT).expanduser()
    if not path.is_absolute():
        path = (ROOT / path).resolve()
    if not path.is_file():
        return None
    suffix = path.suffix.lower()
    if suffix == ".py":
        argv = [sys.executable, str(path)]
    elif suffix in (".bat", ".cmd"):
        argv = ["cmd.exe", "/c", str(path)]
    elif suffix == ".exe":
        argv = [str(path)]
    else:
        return None
    return ("Custom script", argv, path.parent)


def resolve_action(action: str) -> tuple[str, list[str], Path | None] | str:
    """Maps an allowlisted action id to (label, argv, cwd) or an error reason."""
    if action in FIXED_ACTIONS:
        label, argv = FIXED_ACTIONS[action]
        return (label, argv, None)
    if action == "open_custom":
        resolved = resolve_custom_script()
        if resolved is None:
            return "Action not configured: open_custom"
        return resolved
    return "Action not allowed"


def effective_actions() -> list[str]:
    ids = list(FIXED_ACTIONS)
    if resolve_custom_script() is not None:
        ids.append("open_custom")
    return ids


class BridgeHandler(BaseHTTPRequestHandler):
    server_version = "UltronActionBridge/1.0"

    def log_message(self, fmt: str, *args: object) -> None:  # noqa: A003
        sys.stdout.write("[bridge] %s %s\n" % (self.address_string(), fmt % args))
        sys.stdout.flush()

    # ---------- helpers ----------

    def host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        if not host:
            return False
        return host.split(":", 1)[0] in ALLOWED_HOSTNAMES

    def origin_ok(self) -> bool:
        origin = (self.headers.get("Origin") or "").strip()
        # Non-browser clients (curl, tests) send no Origin header.
        return not origin or origin in ALLOWED_ORIGINS

    def send_cors_headers(self) -> None:
        origin = (self.headers.get("Origin") or "").strip()
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Action-Token")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Max-Age", "600")

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def reject_bad_origin_or_host(self) -> bool:
        if not self.host_ok() or not self.origin_ok():
            self.send_json(403, {"ok": False, "error": "Forbidden origin or host"})
            return True
        return False

    # ---------- HTTP methods ----------

    def do_OPTIONS(self) -> None:  # noqa: N802
        if self.reject_bad_origin_or_host():
            return
        self.send_response(204)
        self.send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        if self.reject_bad_origin_or_host():
            return
        if self.path.split("?", 1)[0] == "/health":
            self.send_json(
                200,
                {
                    "ok": True,
                    "service": "ultron-action-bridge",
                    "actions": effective_actions(),
                },
            )
            return
        self.send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.reject_bad_origin_or_host():
            return
        if self.path.split("?", 1)[0] != "/run":
            self.send_json(404, {"ok": False, "error": "Not found"})
            return

        if not TOKEN:
            self.send_json(
                503,
                {
                    "ok": False,
                    "error": "Bridge token is not configured. Set VITE_ACTION_BRIDGE_TOKEN in .env.local.",
                },
            )
            return

        provided = (self.headers.get("X-Action-Token") or "").strip()
        if not provided or not hmac.compare_digest(provided, TOKEN):
            self.send_json(401, {"ok": False, "error": "Unauthorized"})
            return

        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = -1
        if length < 0:
            self.send_json(400, {"ok": False, "error": "Invalid Content-Length"})
            return
        if length > MAX_BODY_BYTES:
            self.send_json(413, {"ok": False, "error": "Request body too large"})
            return

        raw = self.rfile.read(length) if length else b""
        try:
            data = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send_json(400, {"ok": False, "error": "Invalid JSON"})
            return
        if not isinstance(data, dict):
            self.send_json(400, {"ok": False, "error": "Expected a JSON object"})
            return

        action = data.get("action")
        if not isinstance(action, str) or not action.strip():
            self.send_json(400, {"ok": False, "error": "Missing action id"})
            return
        action = action.strip()

        resolved = resolve_action(action)
        if isinstance(resolved, str):
            # Unknown ids (e.g. delete_system_files) and unconfigured custom
            # actions are rejected here; nothing is executed.
            sys.stdout.write(f"[bridge] rejected action {action!r}: {resolved}\n")
            sys.stdout.flush()
            self.send_json(403, {"ok": False, "error": resolved})
            return

        label, argv, cwd = resolved
        try:
            subprocess.Popen(  # noqa: S603 - fixed argv from the allowlist only
                argv,
                cwd=str(cwd) if cwd else None,
                close_fds=True,
            )
        except OSError as exc:
            self.send_json(500, {"ok": False, "error": f"Failed to launch {label}: {exc}"})
            return

        sys.stdout.write(f"[bridge] launched {label} ({action})\n")
        sys.stdout.flush()
        self.send_json(200, {"ok": True, "action": action, "label": label})


class BridgeServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> None:
    # Keep logs visible immediately even when stdout is redirected to a file.
    try:
        sys.stdout.reconfigure(line_buffering=True)  # type: ignore[attr-defined]
    except (AttributeError, ValueError):
        pass
    print("Ultron Action Bridge")
    print(f"  listening : http://127.0.0.1:{PORT} (loopback only)")
    print(f"  token     : {'loaded' if TOKEN else 'MISSING — set VITE_ACTION_BRIDGE_TOKEN in .env.local'}")
    print(f"  allowlist : {', '.join(effective_actions())}")
    if resolve_custom_script() is None:
        print("  custom    : not configured (set ACTION_BRIDGE_CUSTOM_SCRIPT in .env.local)")
    if not TOKEN:
        print("  NOTE      : /run will refuse requests until a token is configured.", file=sys.stderr)
    server = BridgeServer(("127.0.0.1", PORT), BridgeHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[bridge] stopped")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
