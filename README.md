# MYRAA 1.6.1 — source code

MYRAA is a 3D AI companion for Windows: she talks with you by voice (Google Gemini Live),
can see your screen when you allow it, controls apps and files on your PC, and lives on your
desktop as a character you can drag onto windows.

This pack is the full source. If you just want to use MYRAA, install the setup .exe instead.

## Download MYRAA

Download the latest Windows installer or portable app from the
[MYRAA releases](https://github.com/paisabasic-dot/MYRAA/releases/latest) page.
Choose **MYRAA-Setup** to install the app, or **MYRAA-Portable** to run it without installing.

## Default character

Every launch starts with **[Vita](public/characters/vita/SOURCE.md)** by VRoid Project.
**[AIRI · Avatar Sample B](public/characters/avatarsample-b/LICENSE.txt)** stays
available in Character Studio. Both models, their textures and licenses ship
with the app and work offline.

To regenerate either model from its original file, use the corresponding command.

```
node --import tsx tools/import-vita.mjs path/to/vita.vrm
node --import tsx tools/import-airi-samples.mjs "D:\Ai World\Airi\airi-main" --bundle-b
```

Open **Settings → Character & companion → Character Studio**. Click a portrait
to switch for this session. The checkmark shows which model is in use. Scroll
the list to browse, or use search when there are five or more characters.
**Import character** accepts a PMX file, a ZIP archive or a model folder.
Your imports stay on this PC.

Drag the preview to rotate it and scroll over it to zoom. Choose **Edit** to
pose the model and **Characters** to return to the list. The **Controls**
button shows the camera shortcuts.

## Live background

**Aurora Lake** is the default background. The northern lights, stars and water
reflections animate locally. In **Settings → General → Background**, choose
**Twilight** to return to the original view. Turn off **Animations** to keep
Aurora Lake still. The background also pauses when the window is hidden or
your system requests reduced motion.

## ChatGPT for computer control and memory

1. Open **Settings → AI models & keys → Accounts**. On the **OpenAI** row, click **Continue with ChatGPT**, approve access in the browser and return to MYRAA. MYRAA uses [OpenAI's sign-in for local apps](https://developers.openai.com/siwc/token-sharing-open-source/sign-in). It does not read credentials from Codex. The separate **Add key** option on the OpenAI row uses API billing.
2. Under **Default**, choose a **Chat model** for computer control. Expand **Memory** to pick a separate model for conversation summaries or copy the chat settings. **Voice** continues to use Gemini Live. Add or replace your [Gemini key](https://aistudio.google.com/) under **Accounts → Gemini**.
3. When available, choose a model ending in **Fast**, set effort to **Low** and press **Test** to send a small request. The result shows the speed OpenAI reports for that response. A Fast request can be served at Standard speed. Higher speeds can use your plan or credits more quickly. **Refresh models** reloads account availability.

**Lite mode** trims older action results and screen details sent to the computer planner. **Hybrid** can assign other models to complex plans or tasks with screenshots. **Subagents** controls the existing screen reader and target finder. **Backups** lets you choose up to two models in order for temporary failures. The permission checks, task panel, pause, takeover and emergency stop remain available.

If the browser stays behind another window, use **Open browser again** in Accounts. This reopens the current sign-in request. When using Edge, Chrome or Brave as your default browser, MYRAA asks it for a separate window. After you cancel or the request expires, use **Continue with ChatGPT** and finish in the newly opened window.

Signing in leaves the model choices unchanged until you select a ChatGPT model. Computer tasks may send screen images and text to the selected provider. Memory tasks can send conversation excerpts and saved facts. Check the automatic fallback setting if you want to limit which providers receive this information.

Windows protects saved sign-in tokens for your Windows account. **Manage usage** opens ChatGPT settings. **Sign out** requests revocation and restores the defaults for roles using ChatGPT. Pick a saved account or **Add another account** to reconnect. Only one account is active at a time. **Sign out and forget** also clears the local registration. Signing out preserves your MYRAA memories. Installer packages exclude personal data, credentials, logs and settings.

## Requirements

- Windows 10 or 11 (64-bit)
- Node.js 20 or newer (https://nodejs.org)
- Python 3.11 (only to run or rebuild the desktop agent from source)
- Rust with the MSVC toolchain, Visual C++ build tools and Windows SDK to build the optional [Roamies Hands helper](native/roamies-hands/README.md). Windows packages include the compiled helper.

## Computer use on Windows

Use the regular message bar or voice. To send a request straight to the task
panel, prefix it with `/pc`. For example, try the following requests.

- `open notepad and write motu patlu` opens Notepad, fills a single empty editor and verifies the text locally. It does not save a file. Quote longer literal text to distinguish it from a writing request.
- `Play Motu Patlu`, `Open YouTube and play Motu Patlu` and `Play Motu Patlu on YouTube` use the same shortcut. MYRAA looks for a regular video with a matching title and opens its watch page directly in your default browser. For other titles say `Play “title” on YouTube`.
- `Open YouTube and play the first video. Skip ads if possible.` opens the homepage once and uses the browser’s accessibility controls. It selects the first visible regular video and checks the player. You can leave off the last sentence to play without pressing Skip.
- `/pc Read the open window and find the text “Order number”`
- `/pc Hover over Help and tell me which options appear`
- `/pc Choose Teal in the Color dropdown`
- `/pc Scroll the open list to the end`

The YouTube shortcut starts on a completed voice transcription or a matching
tool call. Typed requests use the same task panel. Once recognized, this
command runs without planner or screenshot analysis calls. With web, screen
and control permissions allowed, MYRAA sends a public search to YouTube
without browser cookies. If lookup fails, MYRAA uses the visible results in
your browser. It checks the requested video ID and player state, including
when the video opens behind MYRAA. It only presses controls on a verified
foreground page. The browser must expose those controls to Windows.
If asked to skip opening ads, MYRAA waits up
to 25 seconds for YouTube’s own Skip button. It stops once playback is
verified. Later ads and ads without a Skip button are unaffected.

### Roamies Hands

MYRAA uses the Windows helper from Roamies for desktop control. In Settings,
look for **Roamies Hands for Windows** under **While MYRAA works**. It checks
the app and window, then locates the requested control again before acting.
The agent can focus windows, select items, set fields, expand lists, toggle
controls and use single, double and right clicks. If a window provides no
usable controls, the existing Windows reader can inspect it. MYRAA never
replays an uncertain click through a second backend. Browser-only mode
disables local desktop control.

The standalone Roamies Hands helper supplies window reading, local Windows
OCR, clicks by exact label, hover, verified field entry, dropdown selection and
scrolling in four directions. Windows OCR needs a language with OCR support.
The planner can use nearby text to distinguish repeated labels. These actions
use MYRAA's existing permissions. Text and results observed by planned tasks
can be passed to your selected model. Pause, Take over, Stop and Emergency
stop stay on the task panel. Stopping cannot undo input already delivered.

`npm run dev` and `npm run build` build the helper on Windows when Rust is
available. Use `npm run build:hands` to build it separately. Restart MYRAA
after adding it. Settings shows **Roamies Hands for Windows** when the helper is
available. The original tools remain available without the helper.
`npm run dev:browser` keeps native control disabled. Building a Windows
installer requires the Rust toolchain. The [helper source and license](native/roamies-hands/README.md)
are included in the packaged app under `resources/app/native/roamies-hands`.

## Run it in development

```
npm install
pip install -r desktop_agent/requirements.txt
npm run dev
```

For browser use without starting the Python desktop agent or observer, run
`npm run dev:browser` instead of `npm run dev`. Python is optional in this mode.

Open http://localhost:3000 in Chrome. The first screen asks for your Gemini API key
(stored encrypted with Windows DPAPI in your user data folder, never in the project).

Desktop app (Electron, with the desktop companion):

```
npm run app
```

Optional: copy `.env.example` to `.env` for development settings. Do not put a real key in a file
you share.

## Build the installer

1. Build the desktop agent (PyInstaller):
   ```
   pip install pyinstaller
   pyinstaller desktop_agent.spec --distpath agent_dist --workpath agent_build
   ```
2. Build the public installer with Vita and Avatar Sample B.
   ```
   npm run dist:public
   ```
   Output: `release-public/MYRAA-Setup-<version>.exe`

Both builds include Vita and Avatar Sample B. Use `dist:public` to exclude any private models
you may have added under `assets/characters/`.

## Project map

| Folder | What it is |
|---|---|
| `src/` | React UI, the 3D character engine (three.js, MMD/PMX), desktop companion renderer |
| `electron/` | Desktop shell: windows, tray, desktop companion brain, crash recovery |
| `server.ts`, `runtime/` | Local backend (Express + WebSocket), Gemini Live bridge |
| `agent/` | PC-control agent: planner, actions, WhatsApp/chat helpers, safety checks |
| `desktop_agent/` | Python tool server (UI Automation, input, files, apps) |
| `models/` | Model router (Gemini and others) |
| `voice/` | Live voice tools |
| `settings/`, `permissions/`, `secrets/` | Settings, permission engine, DPAPI key store |
| `character_import/` | PMX importer and capability report |
| `cognition/`, `memory/`, `presence/` | Memory, initiative and presence |

## Main window controls

Drag the character to rotate the view, scroll to zoom, and double-click to reset.
Hold Shift while dragging to move the fabric when cloth simulation is enabled.
Press L to lock or unlock the camera.

Select **Turn on** to talk, or type in the chat bar. Enter sends the message
and Shift+Enter starts a new line. The left toolbar opens **Settings**,
**Share screen** and **ESP32-CAM**. In Settings, choose **AI models & keys** to change the AI,
**Character & companion** to open Character Studio, or **General** to manage memories.

## ESP32-CAM over USB

Double-click **Start MYRAA Camera.cmd** in this source folder or use the camera
button in MYRAA. You can also say or type **Open camera**, type `/camera`, or
launch the desktop executable with `--camera`. Switching to the full camera
view ends the regular voice session and screen share.

In **main chat**, say or type **What do you see?**, **What am I holding?** or
type `/see`. MYRAA briefly opens a camera panel and sends one freshly exposed
frame to the configured Gemini service for a spoken and captioned response.
There is no continuous camera upload in main chat. Ask **What is on my
screen?** to request a screen capture instead. **Camera light on** starts a
local preview in chat and keeps it visible. Use **Light off** or **Close
camera** to finish. The camera does not drive motors. **Move forward** reports
the missing controller without starting a desktop task.

When the desktop app is visible and idle, it opens the local preview on
startup or when Windows detects the USB adapter. Uncheck **Open preview when
USB connects** to turn this off. **Back to chat** keeps the preview closed
until the next USB attachment or app launch. This feature runs inside MYRAA
and does not start a Windows background service.

The preview, frame rate, lighting and motion checks run locally. On the key
setup screen, **Preview ESP32-CAM locally** works without signing in.
The **Light** button switches the white LED on the board. It shows the state
reported by the firmware. With v4, the light starts off and stays on while
the viewer keeps the stream active. It turns off on request, on pause or
close, or if communication is lost. The sun button toggles automatic
brightness correction and noise reduction, which start enabled and also
apply to questions. The preview limits shadow gain to 2.3× and leaves
highlights intact. Turn the sun button off to see the raw camera image.

* **Analyze frame** and camera questions in main chat wait for fresh frames
  and check exposure locally. The thumbnail shows the single image selected
  for Gemini. If the image is effectively black or washed out, MYRAA gives
  local guidance and skips the upload. Each new general description starts
  with a clean conversation. Typed follow-ups can use the previous context.
* **Auto light for dim camera questions** starts enabled. If needed, MYRAA
  briefly uses the white LED and waits for the sensor to adjust. A light you
  turned on yourself stays on. Switching it off manually suppresses automatic
  lighting for this window until you re-enable it or restart. Uncheck the
  option to disable it across restarts. With live voice, automatic light can
  stay on until the session ends. The local preview alone never activates it.
* **Live voice** starts a separate conversation, sends the first image for
  analysis and shares microphone audio and up to one frame a second with
  Gemini until **End voice**. These requests use your Gemini quota.
* Try **Light on**, **Light off**, **Brighten the view**, **Restore brightness**, **Rotate the camera**,
  **Switch to 800**, **Switch to 1024**, **Switch to 1600** or **Close camera** by text or voice.
  Recognized typed controls run locally. The size selector reflects the actual
  received frames. The default is **Clear · 800 × 600**. Choose 320 × 240 or
  640 × 480 for smoother motion. Use 1024 × 768 or 1600 × 1200 for more
  detail with a still subject. Larger frames take longer over USB. The app
  remembers your selection. A separate, smaller copy may be used for Gemini
  so that a high-resolution preview fits the request limit.
* **Pause**, minimizing the window and **Back to chat** stop camera chat and
  release this preview. Restoring the window resumes an unpaused local preview.
  Start **Live voice** again to share audio and video. Another open preview
  or the separate USB viewer can keep the device streaming.

The camera conversation has no desktop tools. MYRAA does not record this
video or add camera chat to its memory. A car or other actuator needs a
separate controller integration. Camera mode sends only video size, camera
light and stop-streaming commands to the ESP32.

### Connection and troubleshooting

This integration uses [CameraUSB v4](firmware/CameraUSB/CameraUSB.ino) on this ESP32-CAM
and its CH340 adapter. It recognizes the `USBCAM1` packets at 1,000,000 baud
and checks each JPEG's CRC32. The board also sends `USBCAM2` light status.
The viewer falls back to 1,500,000 baud for older firmware. V1 has no LED
control and v2 had a 60-second light limit.
No Wi-Fi setup is needed. See [firmware notes](firmware/README.md).

MYRAA shares the existing USB viewer at `127.0.0.1:8080` if it is running.
Otherwise it follows a single matching CH340 adapter if Windows changes its
number. The tested board is now on COM4. To pick a different port, set
`MYRAA_CAMERA_PORT=COM5` in the environment before starting MYRAA.
Close Arduino Serial Monitor if it holds the port. If Windows still lists the
board but frames stop, unplug USB for five seconds and reconnect it. Leave
the preview open for automatic retries. Run `npm run test:camera` for the
offline protocol and camera tests.

## Graphics quality

Settings → Character → Graphics quality: Auto, High, Medium, Optimized, Potato PC.
Auto keeps edge smoothing and 2048-pixel textures through the first graphics
failure. It lowers the frame rate and reduces effects first. Repeated failures
can still switch to Potato PC. Choosing a preset manually overrides Auto.

## Safety

- The API key never reaches the web page; all Gemini calls go through the local backend.
- High-risk actions (sending messages, deleting, installing, purchases) ask for confirmation.
- Text from websites, documents and the screen is treated as untrusted data.
- Stop everything any time with the emergency shortcut (default Ctrl+Alt+Shift+S).
