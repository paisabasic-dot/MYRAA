import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { browserShortcutHandler, isYouTubeHome } from "./voice/browserShortcut";
import type { Decision } from "./permissions/types";

const root = process.cwd();
const serverSource = readFileSync(path.join(root, "server.ts"), "utf8");
const appSource = readFileSync(path.join(root, "src", "App.tsx"), "utf8");
const registrySource = readFileSync(path.join(root, "desktop_agent", "registry.py"), "utf8");

test("the YouTube shortcut resolves only an exact name or homepage", () => {
  for (const name of ["YouTube", " you tube ", "yotube", "youtube.com", "https://www.youtube.com/"]) {
    assert.equal(isYouTubeHome({ name }), true, name);
  }
  for (const url of ["https://youtube.com.example.org", "https://youtube.com/@person", "file:///youtube.com", "https://youtube.com?foo=bar", "https://youtube.com@other.example/"]) {
    assert.equal(isYouTubeHome({ name: "youtube", url }), false, url);
  }
});

test("browser-only YouTube respects browser permissions, cancellation and duplicate requests", async () => {
  let decision: Decision = "deny";
  const opened: string[] = [];
  const execute = browserShortcutHandler({
    check: (capability, context) => {
      assert.equal(capability, "BROWSE_WEB");
      assert.equal(context?.domain, "www.youtube.com");
      return { capability, decision, reason: decision, locked: false };
    },
  }, url => { opened.push(url); return true; });
  const signal = new AbortController().signal;
  const run = () => execute("openWebsite", { name: "YouTube" }, signal);
  assert.equal((await run()).ok, false);
  decision = "ask";
  assert.equal((await run()).ok, false);
  decision = "allow";
  assert.equal((await execute("openWebsite", { name: "youtube" }, AbortSignal.abort())).ok, false);
  assert.equal((await execute("openApplication", { name: "youtube" }, signal)).ok, false);
  assert.deepEqual(opened, []);
  assert.equal((await run()).ok, true);
  assert.equal((await run()).ok, true);
  assert.deepEqual(opened, ["https://www.youtube.com/"]);
});

test("only the Windows default-browser tool family is exposed", () => {
  for (const removedTool of [
    "browserOpen",
    "browserSearch",
    "browserClick",
    "browserMediaControl",
    "browserTabAction",
    "desktopBrowser",
  ]) {
    assert.equal(serverSource.includes(removedTool), false, `${removedTool} remains in server.ts`);
    assert.equal(registrySource.includes(removedTool), false, `${removedTool} remains in registry.py`);
  }

  for (const realPcTool of ["openWebsite", "searchYouTube", "viewScreen", "clickText", "typeText"]) {
    assert.equal(serverSource.includes(`name: "${realPcTool}"`), true, `${realPcTool} is missing`);
  }
});

test("the renderer has no embedded browser component", () => {
  assert.equal(appSource.includes("BrowserAgent"), false);
  assert.equal(appSource.includes("activeProjectorUrl"), false);
  assert.equal(existsSync(path.join(root, "src", "components", "BrowserAgent.tsx")), false);
  assert.equal(existsSync(path.join(root, "local-agent.js")), false);
  assert.equal(existsSync(path.join(root, "desktop_agent", "tools_browser.py")), false);
});
