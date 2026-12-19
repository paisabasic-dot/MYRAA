import type { WebSocket } from "ws";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { needsUsbRetry, UsbDecoder, viewerFrames } from "./protocol";
import { defaultCameraWidth, isCameraWidth, type CameraWidth } from "../shared/camera";

const viewer = "http://127.0.0.1:8080";
const viewerId = "esp32-cam-usb-v1";
const com = /^COM[1-9]\d{0,2}$/i;

export async function cameraPort() {
  const preferred = process.env.MYRAA_CAMERA_PORT?.toUpperCase();
  const { autoDetect } = await import("@serialport/bindings-cpp");
  const ports = await autoDetect().list();
  const adapters = ports.filter(p => com.test(p.path) && p.vendorId?.toUpperCase() === "1A86" && p.productId === "7523");
  if (preferred) return com.test(preferred) && ports.some(p => p.path === preferred) ? preferred : undefined;
  return adapters.length === 1 ? adapters[0].path : adapters.find(p => p.path === "COM4")?.path;
}

async function existingViewer(signal: AbortSignal) {
  try {
    const res = await fetch(viewer + "/status", {
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(800)]),
    });
    if (!res.ok || !res.headers.get("content-type")?.startsWith("application/json")) return null;
    const data = await res.json();
    if (data.app === viewerId && com.test(data.port) && isCameraWidth(data.mode)) {
      return data as { port: string; mode: CameraWidth; max_width?: number; light?: boolean; viewers?: number };
    }
  } catch { /* The standalone viewer is optional. */ }
  return null;
}

/** One local reader for all preview windows. No capture until a window subscribes. */
export class CameraFeed {
  constructor(private readonly findPort = cameraPort) {}

  private clients = new Set<WebSocket>();
  private controller?: AbortController;
  private status = "";
  private width: CameraWidth = defaultCameraWidth;
  private maxWidth: CameraWidth = 640;
  private requestedWidth = false;
  private light: boolean | undefined;
  private pendingLight: boolean | undefined;
  private lightOwner?: WebSocket;
  private assistTimer?: ReturnType<typeof setTimeout>;
  private lastRetry = 0;
  private baudRate = 1_000_000;

  // A temporary light must never turn off a lamp the user switched on.
  // The timer also protects against a stalled renderer during capture.
  private releaseAssist(ws: WebSocket) {
    if (!this.assistTimer || this.lightOwner !== ws) return;
    clearTimeout(this.assistTimer);
    this.assistTimer = undefined;
    this.lightOwner = undefined;
    this.pendingLight = false;
  }

  attach(ws: WebSocket) {
    this.clients.add(ws);
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      this.clients.delete(ws);
      this.releaseAssist(ws);
      if (this.lightOwner === ws) {
        this.pendingLight = false;
        this.lightOwner = undefined;
      }
      if (!this.clients.size) this.controller?.abort();
    });
    ws.on("message", data => {
      const value = data.toString();
      const width = Number(value);
      if (isCameraWidth(width) && String(width) === value) {
        this.width = width;
        this.requestedWidth = true;
      }
      if (value === "light-release") this.releaseAssist(ws);
      if (value === "light-assist" && this.light === false && !this.lightOwner && this.pendingLight === undefined) {
        this.pendingLight = true;
        this.lightOwner = ws;
        this.assistTimer = setTimeout(() => this.releaseAssist(ws), 7000);
      }
      if (value === "light-extend" && this.lightOwner === ws && this.assistTimer) this.assistTimer.refresh();
      if (this.light !== undefined && (value === "light-on" || value === "light-off")) {
        clearTimeout(this.assistTimer);
        this.assistTimer = undefined;
        this.pendingLight = value === "light-on";
        this.lightOwner = this.pendingLight ? ws : undefined;
      }
    });
    if (this.status) ws.send(this.status);
    if (!this.controller) void this.start();
  }

  private notify(port: string, message: string) {
    const status = JSON.stringify({ port, message, light: this.light ?? null, maxWidth: this.maxWidth });
    if (this.status === status) return;
    this.status = status;
    for (const ws of this.clients) if (ws.readyState === 1) ws.send(status);
  }

  private push(jpeg: Buffer) {
    // A stalled tab must never queue a backlog of camera images.
    for (const ws of this.clients) {
      if (ws.readyState === 1 && ws.bufferedAmount < 64 * 1024) ws.send(jpeg);
    }
  }

  private async start() {
    const controller = this.controller = new AbortController();
    const signal = controller.signal;
    const preferred = (process.env.MYRAA_CAMERA_PORT || "").toUpperCase();
    let port = preferred;
    this.light = undefined;
    this.maxWidth = 640;
    let failure = "No video yet. Retrying the USB connection…";
    this.notify(port, "Connecting to the camera…");
    try {
      const [bridge, detected] = await Promise.all([existingViewer(signal), this.findPort().catch(() => undefined)]);
      if (signal.aborted) return;
      if (bridge && (!preferred || bridge.port === preferred) && (!detected || detected === bridge.port)) {
        port = bridge.port;
        if (bridge.max_width && isCameraWidth(bridge.max_width)) this.maxWidth = bridge.max_width;
        this.notify(port, "Connecting to USB viewer…");
        await this.readViewer(port, bridge.mode, signal);
      } else {
        if (!detected || signal.aborted) {
          failure = "Waiting for the ESP32-CAM USB adapter. Connect the board to start video.";
          return;
        }
        port = detected;
        const { autoDetect } = await import("@serialport/bindings-cpp");
        const binding = autoDetect();
        this.notify(port, "Waiting for ESP32-CAM…");
        const config = { path: port, hupcl: false, rtscts: false };
        const open = () => binding.open({ ...config, baudRate: this.baudRate });
        const device = await open().catch(async error => {
          // Some CH340 drivers reject a repeated high-speed open.
          if (signal.aborted || !String(error).includes("SetCommState")) throw error;
          await (await binding.open({ ...config, baudRate: 9600 })).close();
          if (signal.aborted) throw error;
          return open();
        });
        const decoder = new UsbDecoder();
        const buffer = Buffer.alloc(65536);
        let identified = false;
        let requested = 0;
        let lastRequest = 0;
        let lastPacket = Date.now();
        let lastFrame = lastPacket;
        let lastCheck = lastPacket;
        let sharing = false;
        const close = async () => {
          if (device.isOpen) await device.close().catch(() => {});
        };
        const watchdog = setInterval(() => {
          const elapsed = Date.now() - lastPacket;
          if (!device.isOpen || signal.aborted) return;
          if (!identified && elapsed > 1250) {
            // Legacy CameraUSB v1/v2 used 1.5 Mbaud. Probe passively, without
            // sending bytes to devices that have not identified themselves.
            this.baudRate = this.baudRate === 1_000_000 ? 1_500_000 : 1_000_000;
            void close();
          } else if (elapsed > 2600 || Date.now() - lastFrame > 3500) void close();
        }, 200);
        // If the browser viewer opens second, allow it to take over USB and share
        // a single stream. An idle viewer should not interrupt the desktop feed.
        const checkViewer = setInterval(() => {
          void existingViewer(signal).then(next => {
            sharing = !!(next?.port === port && next.viewers);
          });
        }, 2500);
        let stopping: Promise<void> | undefined;
        const stop = () => {
          stopping = (async () => {
            if (identified && device.isOpen) {
              await device.write(Buffer.from("\nCAM1 STOP\n")).catch(() => {});
              // Keep rapid chat/preview handoffs from reopening the sensor
              // while its previous capture is still shutting down.
              await new Promise(resolve => setTimeout(resolve, 65));
            }
            await close();
          })();
        };
        signal.addEventListener("abort", stop, { once: true });
        try {
          while (!signal.aborted && device.isOpen) {
            const { bytesRead } = await device.read(buffer, 0, buffer.length);
            if (signal.aborted) break;
            for (const packet of decoder.feed(buffer.subarray(0, bytesRead))) {
              if (signal.aborted) break;
              identified = true;
              lastPacket = Date.now();
              // V4 keeps the old 640 heartbeat for older viewers. Its status
              // packet explicitly advertises full-size capture with PSRAM.
              if ("light" in packet && isCameraWidth(packet.width)) this.maxWidth = packet.width;
              else if (packet.error === 0 && packet.width === 320) this.maxWidth = 320;
              if (packet.light !== undefined) {
                this.light = packet.light;
                if (decoder.accepted) this.notify(port, "");
              }
              if (packet.error) this.notify(port, "Restarting the sensor (0x" + packet.error.toString(16) + "). Check power and the camera ribbon if this repeats.");
              if (packet.jpeg) {
                lastFrame = lastPacket;
                this.notify(port, "");
                this.push(packet.jpeg);
              }
              if (sharing && !this.light && this.pendingLight !== true) {
                await device.write(Buffer.from("\nCAM1 STOP\n"));
                failure = "Sharing USB video with the browser…";
                return;
              }
              // Do not write until a valid camera heartbeat, status or frame identifies the board.
              const target = Math.min(this.width, this.maxWidth);
              if (requested !== target || lastPacket - lastRequest >= 650) {
                requested = target;
                lastRequest = lastPacket;
                await device.write(Buffer.from("\nCAM1 " + requested + "\n"));
              }
            }
            // A large JPEG can take a second to arrive. Send an LED request
            // between USB reads instead of waiting for that JPEG to finish.
            if (identified && this.pendingLight !== undefined && !signal.aborted) {
              const on = this.pendingLight;
              this.pendingLight = undefined;
              await device.write(Buffer.from(on ? "\nCAM2 LIGHT ON\n" : "\nCAM2 LIGHT OFF\n"));
            }
            const now = Date.now();
            if (now - lastCheck >= 2500) {
              lastCheck = now;
              if (identified && needsUsbRetry(decoder.accepted, decoder.discarded) && now - this.lastRetry >= 15_000) {
                this.lastRetry = now;
                failure = "USB frames were damaged. Reconnecting…";
                // Let the lease survive a quick reopen, including an active
                // LED. Explicit pause and close still send CAM1 STOP.
                return;
              }
              decoder.accepted = decoder.discarded = 0;
            }
          }
        } finally {
          clearInterval(checkViewer);
          clearInterval(watchdog);
          signal.removeEventListener("abort", stop);
          await stopping;
          await close();
        }
      }
    } catch (error) {
      if (/SetCommState/.test(String(error))) {
        failure = "Windows could not start the USB adapter. Unplug it for five seconds, then reconnect it.";
      } else if (/access denied|access is denied|busy|in use|permission denied/i.test(String(error))) {
        failure = port + " is busy. Close Arduino Serial Monitor or other camera apps. Retrying…";
      }
    }
    finally {
      if (this.lightOwner) this.releaseAssist(this.lightOwner);
      this.light = undefined;
      if (signal.aborted || this.pendingLight === true) this.pendingLight = undefined;
      if (signal.aborted) this.lightOwner = undefined;
      if (!this.clients.size) this.requestedWidth = false;
      if (!signal.aborted) {
        this.notify(port, failure);
        await new Promise(resolve => setTimeout(resolve, 420));
      }
      controller.abort();
      this.controller = undefined;
      this.status = "";
      if (this.clients.size) void this.start();
    }
  }

  private async readViewer(port: string, mode: CameraWidth, signal: AbortSignal) {
    if (!this.requestedWidth) this.width = mode;
    const target = () => this.width <= this.maxWidth ? this.width : this.maxWidth;
    const timeout = new AbortController();
    const active = AbortSignal.any([signal, timeout.signal]);
    let last = Date.now(), checked = 0;
    const post = async (path: string) => {
      const change = await fetch(viewer + path, {
        method: "POST", redirect: "error", signal: active, headers: { "X-Camera-Viewer": viewerId },
      });
      if (!change.ok) throw new Error("USB viewer command failed");
      await change.body?.cancel();
    };
    const watchdog = setInterval(() => {
      if (Date.now() - last > 6000) timeout.abort();
    }, 500);
    try {
      if (mode !== target()) {
        mode = target();
        await post("/mode/" + mode);
      }
      const res = await fetch(viewer + "/stream", { signal: active, redirect: "error" });
      if (!res.ok || !res.body || !res.headers.get("content-type")?.startsWith("multipart/x-mixed-replace")) return;
      for await (const jpeg of viewerFrames(Readable.fromWeb(res.body as ReadableStream<Uint8Array>))) {
        last = Date.now();
        if (this.pendingLight !== undefined) {
          const on = this.pendingLight;
          this.pendingLight = undefined;
          await post(on ? "/light/on" : "/light/off");
          checked = 0;
        }
        if (last - checked > 600) {
          checked = last;
          const status = await existingViewer(active);
          if (status?.max_width && isCameraWidth(status.max_width)) this.maxWidth = status.max_width;
          this.light = typeof status?.light === "boolean" ? status.light : undefined;
          this.notify(port, "");
        }
        this.push(jpeg);
        if (mode === target()) continue;
        mode = target();
        await post("/mode/" + mode);
      }
    } finally {
      timeout.abort();
      clearInterval(watchdog);
      if (this.lightOwner || this.pendingLight === false) {
        await fetch(viewer + "/light/off", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(800), headers: { "X-Camera-Viewer": viewerId },
        }).then(res => res.body?.cancel()).catch(() => {});
      }
    }
  }
}
