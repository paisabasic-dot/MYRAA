"""Opt-in UI Automation test on a disposable Chromium profile and a loopback-only page."""
import http.server
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time

import win32con
import win32gui
import win32process

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from desktop_agent.tools_perception import window_control

HOME = """
<a href="/shorts/wrong">Short</a>
<a href="/channel/wrong">Creator</a>
<a href="/watch?v=AbC_1234-xy">First video</a>
<a href="/watch?v=12345678901">Second video</a>
"""
PLAYER = """
<button onclick="this.textContent='Pause (k)';document.getElementById('ad').hidden=false">Play (k)</button>
<button>Mute (m)</button>
<button>Skip navigation</button>
<div id="ad" hidden>
  <span>Visit advertiser</span>
  <button onclick="document.getElementById('ad').remove()">Skip ad</button>
</div>
"""
TITLE = "MYRAA player test"
PROBE_URL = "/watch?v=AbC_1234-xy&autoplay=1"
PROBE = """
<button id="control">Play (k)</button><button>Mute (m)</button>
<script>
  // Simulate an autoplay transition independently of any input. A click
  // fails the fixture so a read-only check cannot make the test pass.
  document.addEventListener("click", () => document.body.textContent = "Unexpected click");
  const control = document.getElementById("control");
  setInterval(() => control.textContent = control.textContent === "Play (k)" ? "Pause (k)" : "Play (k)", 1200);
</script>
"""


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path not in ("/", "/watch?v=AbC_1234-xy", PROBE_URL):
            self.send_error(404)
            return
        page = PROBE if self.path == PROBE_URL else HOME if self.path == "/" else PLAYER
        body = f"<!DOCTYPE html><title>{TITLE}</title><style>body {{font-size:22px;margin:8%}}button,a {{padding:16px}}</style>{page}"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *args):
        pass


def fixture_window(child):
    matches = []

    def visit(hwnd, _):
        if (win32process.GetWindowThreadProcessId(hwnd)[1] == child.pid
                and win32gui.IsWindowVisible(hwnd) and TITLE in win32gui.GetWindowText(hwnd)):
            matches.append(hwnd)

    win32gui.EnumWindows(visit, None)
    return matches[0] if matches else None


def main():
    probe = "--probe" in sys.argv
    local = Path(os.environ["LOCALAPPDATA"])
    candidates = sorted((local / "ms-playwright").glob("chromium-*/chrome-win*/chrome.exe"))
    edge = Path(os.environ.get("ProgramFiles(x86)", os.environ["ProgramFiles"])) / "Microsoft/Edge/Application/msedge.exe"
    chrome = Path(os.environ["ProgramFiles"]) / "Google/Chrome/Application/chrome.exe"
    browser = Path(os.environ["MYRAA_TEST_CHROME"]) if "MYRAA_TEST_CHROME" in os.environ else next(
        (p for p in [edge, *reversed(candidates), chrome] if p.is_file()), None)
    assert browser and browser.is_file(), "Set MYRAA_TEST_CHROME to a Chromium-based browser executable"
    cargo = ["cargo", "test", "--locked", "--release", "--manifest-path", "native/roamies-hands/Cargo.toml"]
    subprocess.run([*cargo, "--no-run"], cwd=ROOT, check=True)
    if not probe:
        for _ in range(600):
            if win32gui.GetForegroundWindow():
                break
            time.sleep(.2)
        assert win32gui.GetForegroundWindow(), "This test needs an interactive desktop"
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as httpd, \
            tempfile.TemporaryDirectory(prefix="myraa-player-", ignore_cleanup_errors=True) as profile:
        port = httpd.server_port
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        child = subprocess.Popen([str(browser), "--no-first-run", "--no-default-browser-check", "--no-proxy-server", "--new-window",
                                  "--disable-gpu", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
                                  "--disable-features=CalculateNativeWinOcclusion",
                                  "--disable-sync", "--disable-background-networking", "--disable-background-mode",
                                  f"--user-data-dir={profile}",
                                  "--force-renderer-accessibility",
                                  f"http://127.0.0.1:{port}" + (PROBE_URL if probe else "/")])
        try:
            for _ in range(450):
                hwnd = fixture_window(child)
                if hwnd:
                    break
                time.sleep(.1)
            assert hwnd, "Chromium did not open the local test page"
            assert fixture_window(child) == hwnd
            if not probe and win32gui.GetForegroundWindow() != hwnd:
                assert window_control({"hwnd": hwnd, "action": "focus"})["foreground"]
            env = {**os.environ, "MYRAA_FIXTURE_PID": str(child.pid), "MYRAA_FIXTURE_WINDOW": str(hwnd),
                   "MYRAA_FIXTURE_PORT": str(port), "MYRAA_FIXTURE_PROBE": "1" if probe else "0"}
            subprocess.run([*cargo, "test_browser_player", "--", "--ignored", "--nocapture"],
                           env=env, cwd=ROOT, check=True, timeout=25)
        finally:
            hwnd = fixture_window(child)
            if hwnd:
                win32gui.PostMessage(hwnd, win32con.WM_CLOSE, 0, 0)
            try:
                child.wait(timeout=4)
            except subprocess.TimeoutExpired:
                child.terminate()
                child.wait(timeout=6)
            httpd.shutdown()


if __name__ == "__main__":
    main()
