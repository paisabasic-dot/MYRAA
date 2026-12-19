# Roamies Hands for MYRAA

This directory contains the Rust source of the standalone Windows helper from
[Roamies by KenKaiii](https://github.com/KenKaiii/Roamies), originally in
`showcase/tauri/src-tauri/hands-win`. The supplied Roamies checkout was used
as the source. The helper is licensed under the GNU Affero General Public
License, version 3 only. See [LICENSE](LICENSE) and the Cargo manifest.
The Cargo lockfile pins the dependencies. The original source checkout and
the Roamies app are unnecessary at runtime.

## Changes in MYRAA (2026-12-15)

MYRAA adds the `--myraa` command in `src/main.rs`, implemented in
`src/act/myraa.rs`, with a single JSON request on stdin. It adds foreground
and target checks to `src/act.rs`, excludes MYRAA in `src/win.rs`, and
filters password fields in `src/uia.rs`. The upstream Notepad smoke command
was removed. The integration test uses its own disposable app. Roamies Windows UI Automation,
field matching, text recognition, scrolling, hover detection and input
arbitration are used by this interface. The app passes the observed process
and window IDs, validates one operation at a time, and translates known
progress events for its task panel. It never accepts a raw Hands plan from
the model. Each helper exits after its operation.

The desktop operations in `src/act/myraa/desktop.rs` adapt the window read
and control matching used by Roamies' `sidecar/pointing.mjs` for MYRAA.
Controls use physical pixel bounds. The helper rebuilds the tree before
acting and checks for a matching label and role. A repeated or unnamed
control must also retain its number and position. Foreground checks use
both the window and process IDs. Real input waits for an idle desktop.

The YouTube operation in `src/act/myraa/youtube.rs` checks the foreground browser
and its address, selects a visible watch link in reading order, and checks the
selected video ID before invoking Play or an available Skip button. A separate
read-only check can identify a paused or playing video in a covered window.
That check requires a matching video ID and rejects input. It returns
only the playback state and video ID. The test-only browser fixture uses an
isolated Chrome for Testing profile and a loopback server.

## Build and test

On 64-bit Windows with the Rust MSVC toolchain, the Visual C++ build tools
and Windows SDK, run the following in this directory.

```
cargo build --locked --release --target-dir target
cargo test --locked --release
```

The production executable is `target/release/roamies-hands.exe`. The MYRAA
project root also provides `npm run build:hands` and `npm run test:hands:windows`.
The latter exercises a disposable test window on an active Windows desktop.
Use `npm run test:youtube:windows` for the local browser test. It uses an
isolated profile in Edge or Chrome. Set `MYRAA_TEST_CHROME` to choose a
specific Chromium browser executable.
