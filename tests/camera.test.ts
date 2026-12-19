import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { crc32 } from "node:zlib";
import test from "node:test";
import { GoogleGenAI, type LiveConnectParameters, type LiveServerMessage } from "@google/genai";
import type { WebSocket } from "ws";
import { CameraFeed } from "../camera/feed";
import { cameraConversation, cameraImage } from "../camera/live";
import { needsUsbRetry, UsbDecoder, viewerFrames } from "../camera/protocol";
import { cameraCommand, mainCameraIntent, noDrive, openCameraCommand } from "../shared/camera";
import { measureScene } from "../src/lib/cameraFeed";
import { CameraClarity, shadowCurve } from "../src/lib/cameraClarity";
import { ExposureCheck, exposureProblem, type FrameReading } from "../src/lib/cameraCapture";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 12, 45, 10, 0xff, 0xd9]);
function packet(image: Buffer, width = 640) {
  const header = Buffer.alloc(24);
  header.write("USBCAM1\n");
  header.writeUInt32LE(image.length, 8);
  header.writeUInt32LE(crc32(image), 16);
  header.writeUInt16LE(width, 20);
  header.writeUInt16LE(width * 3 / 4, 22);
  return Buffer.concat([header, image]);
}

test("USB decoder preserves partial packets and rejects noise, wrong dimensions, bad CRCs and short frames", () => {
  const bad = packet(jpeg);
  bad[27] ^= 32;
  const oversized = packet(jpeg);
  oversized.writeUInt32LE(0xffffffff, 8);
  const input = Buffer.concat([
    Buffer.from("boot noise"), packet(Buffer.alloc(0)), packet(jpeg), packet(jpeg, 120), oversized,
    bad, packet(jpeg).subarray(0, -2), packet(jpeg, 320), packet(jpeg),
  ]);
  for (const split of [1, 2, 7, 24, 37, 4096]) {
    const decoder = new UsbDecoder();
    const packets = [];
    for (let i = 0; i < input.length; i += split) packets.push(...decoder.feed(input.subarray(i, i + split)));
    assert.deepEqual(packets, [
      { width: 640, error: 0 }, { width: 640, jpeg }, { width: 320, jpeg }, { width: 640, jpeg },
    ]);
    assert.equal(decoder.accepted, 3);
    assert.equal(decoder.discarded, 4);
  }
});

test("v4 negotiates full resolution and reassembles large JPEGs from short serial reads", () => {
  const status = Buffer.alloc(16);
  status.write("USBCAM2\n");
  status.writeUInt32LE(32 | 16 | 8 | 4, 8);
  status.writeUInt32LE(crc32(status.subarray(8, 12)), 12);
  const large = Buffer.concat([jpeg.subarray(0, -2), Buffer.alloc(131072 - jpeg.length), jpeg.subarray(-2)]);
  const all = Buffer.concat([status, packet(jpeg, 800), packet(jpeg, 1024), packet(large, 1600), packet(jpeg, 640)]);
  const decoder = new UsbDecoder(), decoded = [];
  for (let n = 0; n < all.length; n += 63) decoded.push(...decoder.feed(all.subarray(n, n + 63)));
  all.fill(0);
  assert.deepEqual(decoded, [{ width: 1600, light: false }, { width: 800, jpeg },
    { width: 1024, jpeg }, { width: 1600, jpeg: large }, { width: 640, jpeg }]);
  assert.equal(decoder.discarded, 0);
});

test("a burst of damaged frames needs sustained loss before retrying USB", () => {
  assert.equal(needsUsbRetry(12, 4), false);
  assert.equal(needsUsbRetry(65, 12), false);
  assert.equal(needsUsbRetry(12, 21), true);
});

test("CameraUSB v2 reads interleaved light acknowledgements and ignores a corrupt status", () => {
  function status(flags: number) {
    const buf = Buffer.alloc(16);
    buf.write("USBCAM2\n");
    buf.writeUInt32LE(flags, 8);
    buf.writeUInt32LE(crc32(buf.subarray(8, 12)), 12);
    return buf;
  }
  const bad = status(15);
  bad[8] ^= 1;
  const data = Buffer.concat([status(6), status(12), packet(jpeg), bad, status(15), status(10)]);
  for (const size of [1, 7, 15, 512]) {
    const decoder = new UsbDecoder(), out = [];
    for (let i = 0; i < data.length; i += size) out.push(...decoder.feed(data.subarray(i, i + size)));
    assert.deepEqual(out, [{ width: 640, light: false }, { width: 640, jpeg },
      { width: 640, light: true }, { width: 320, light: false }]);
  }
});

const viewerPacket = Buffer.concat([
  Buffer.from("--usbframe\r\nContent-Type: image/jpeg\r\nContent-Length: " + jpeg.length + "\r\n\r\n"),
  jpeg, Buffer.from("\r\n"),
]);

test("multipart viewer handles arbitrary TCP chunk boundaries and malformed frames", async () => {
  async function* chunks(data: Buffer) {
    for (let i = 0; i < data.length; i += 3) yield data.subarray(i, i + 3);
  }
  const frames = [];
  for await (const frame of viewerFrames(chunks(Buffer.concat([viewerPacket, viewerPacket])))) frames.push(frame);
  assert.deepEqual(frames, [jpeg, jpeg]);
  await assert.rejects(viewerFrames(chunks(Buffer.from("--usbframe\r\nContent-Length: 1000000\r\n\r\n"))).next());
  await assert.rejects(viewerFrames(chunks(Buffer.alloc(1200))).next());
});

test("a shared USB viewer receives only valid mode changes and stops at the last close", async t => {
  const calls: string[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let signal!: AbortSignal;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url.endsWith("/status")) return Response.json({ app: "esp32-cam-usb-v1", port: "COM3", mode: 640, light: false });
    if (url.endsWith("/stream")) {
      signal = init.signal!;
      return new Response(new ReadableStream({ start(c) { stream = c; } }), {
        headers: { "Content-Type": "multipart/x-mixed-replace; boundary=usbframe" },
      });
    }
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("X-Camera-Viewer"), "esp32-cam-usb-v1");
    return new Response("ok");
  });
  const frames: Buffer[] = [];
  const client = () => Object.assign(new EventEmitter(), {
    readyState: 1, bufferedAmount: 0,
    send(msg: Buffer | string) { if (Buffer.isBuffer(msg)) frames.push(msg); },
  });
  const feed = new CameraFeed(async () => "COM3"), a = client(), b = client();
  feed.attach(a as unknown as WebSocket);
  feed.attach(b as unknown as WebSocket);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  a.emit("message", "CAM1 STOP");
  a.emit("message", "light-on");
  stream.enqueue(viewerPacket);
  await tick();
  a.emit("close");
  assert.equal(signal.aborted, false);
  b.emit("message", "320");
  b.emit("message", "light-on");
  b.emit("message", "CAM2 LIGHT OFF");
  stream.enqueue(viewerPacket);
  await tick();
  b.bufferedAmount = 2 ** 20;
  stream.enqueue(viewerPacket);
  await tick();
  b.emit("close");
  assert.equal(signal.aborted, true);
  stream.close();
  await tick();
  assert.deepEqual(frames, [jpeg, jpeg, jpeg]);
  assert.deepEqual(calls, ["/status", "/stream", "/status", "/light/on", "/status", "/mode/320", "/light/off"]
    .map(path => "http://127.0.0.1:8080" + path));
});

test("dark startup and the first buffered frame after LED confirmation are skipped", () => {
  const sample = (time: number, mean: number, light: boolean | null = false): FrameReading =>
    ({ time, mean, floor: 4, peak: 2 * mean, light });
  const check = new ExposureCheck();
  assert.equal(check.next(sample(683, 11), true), "wait");
  assert.equal(check.next(sample(841, 11), true), "illuminate");
  assert.equal(check.next(sample(1193, 16), true), "wait");
  assert.equal(check.next(sample(1767, 27, true), true), "wait");
  assert.equal(check.next(sample(2351, 87, true), true), "capture");
  assert.equal(exposureProblem(sample(2351, 87, true)), "");
  assert.match(exposureProblem(sample(683, 11)), /little detail/);
  assert.match(exposureProblem({ ...sample(10, 255), floor: 254, peak: 255 }), /washed out/);
  const slow = new ExposureCheck();
  assert.equal(slow.next(sample(0, 9), true), "wait");
  assert.equal(slow.next(sample(900, 100), true), "capture");
});

test("capture respects manual light, unsupported boards, opt-out, daylight and no acknowledgement", () => {
  const dim = { mean: 17, peak: 33, floor: 5, light: false };
  for (const light of [true, null, false]) {
    const check = new ExposureCheck();
    assert.equal(check.next({ ...dim, time: 1, light }, light !== false), "wait");
    assert.equal(check.next({ ...dim, time: 400, light }, light !== false), "wait");
    assert.equal(check.next({ ...dim, time: 880, light }, light !== false), "capture");
  }
  const check = new ExposureCheck();
  check.next({ ...dim, time: 10 }, true);
  assert.equal(check.next({ ...dim, time: 760 }, true), "illuminate");
  assert.equal(check.next({ ...dim, time: 2300 }, true), "wait");
  assert.equal(check.next({ ...dim, time: 4300 }, true), "capture");
  const daylight = new ExposureCheck();
  const clear = { ...dim, mean: 110, peak: 193 };
  assert.equal(daylight.next({ ...clear, time: 1 }, true), "wait");
  assert.equal(daylight.next({ ...clear, time: 240 }, true), "capture");
  const reflection = new ExposureCheck();
  reflection.next({ ...dim, time: 0 }, true);
  assert.equal(reflection.next({ ...dim, time: 400, peak: 250 }, true), "illuminate");
});

test("an automatic light release cannot override manual control or another viewer", async t => {
  const calls: string[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let lit = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/status")) return Response.json({ app: "esp32-cam-usb-v1", port: "COM4", mode: 800, max_width: 1600, light: lit });
    if (url.endsWith("/stream")) return new Response(new ReadableStream({start(c) { stream = c; }}), {
      headers: { "Content-Type": "multipart/x-mixed-replace; boundary=usbframe" },
    });
    if (url.includes("/light/")) {
      lit = url.endsWith("/on");
      calls.push(new URL(url).pathname);
    }
    return new Response("ok");
  });
  const feed = new CameraFeed(async () => "COM4");
  const client = () => Object.assign(new EventEmitter(), {readyState: 1, bufferedAmount: 0, send() {}});
  const a = client(), b = client();
  feed.attach(a as unknown as WebSocket);
  feed.attach(b as unknown as WebSocket);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const frame = async () => { stream.enqueue(viewerPacket); await tick(); };
  await tick();
  await frame();
  a.emit("message", "light-assist"); await frame();
  b.emit("message", "light-release"); await frame();
  assert.deepEqual(calls, ["/light/on"]);
  a.emit("message", "light-release"); await frame();
  assert.deepEqual(calls, ["/light/on", "/light/off"]);
  a.emit("message", "light-assist"); await frame();
  b.emit("message", "light-on"); await frame();
  a.emit("message", "light-release"); await frame();
  a.emit("close"); await frame();
  assert.equal(lit, true);
  b.emit("close"); stream.close(); await tick();
  assert.equal(lit, false);
});

test("local lighting and motion do not depend on AI or a key", () => {
  const frame = (luma: number) => new Uint8ClampedArray(4 * 768).fill(luma);
  const dark = measureScene(frame(8));
  assert.equal(dark.lighting, "Low light");
  assert.equal(dark.gain, 2.3);
  assert.equal(measureScene(frame(19)).gain, 2.3);
  assert.equal(measureScene(frame(0)).gain, 1);
  assert.equal(measureScene(frame(52)).gain, 2);
  assert.equal(measureScene(frame(180)).gain, 1);
  assert.equal(dark.motion, false);
  assert.equal(measureScene(frame(16), dark.pixels).motion, false);
  const changed = measureScene(frame(128), dark.pixels);
  assert.equal(changed.motion, true);
  assert.equal(changed.lighting, "Normal light");
  assert.equal(measureScene(frame(255)).lighting, "Very bright");
});

test("shadow lift protects the bright end of the image and never reverses contrast", () => {
  for (const gain of [1, 1.2, 2.4, 4, 6]) {
    const table = shadowCurve(gain);
    assert.equal(table[0], 0);
    assert.equal(table[255], 255);
    for (let i = 1; i < 256; i++) {
      assert.ok(table[i] >= table[i-1]);
      assert.ok(table[i] >= i);
      if (gain === 1) assert.equal(table[i], i);
    }
  }
  const table = shadowCurve(4);
  assert.ok(table[20] >= 70 && table[90] < table[150] && table[150] < table[235]);
});

test("low-light cleanup suppresses false color and protects edges, motion and clipped whites", () => {
  const clarity = new CameraClarity();
  const shadow = new Uint8ClampedArray([32, 12, 28, 255]);
  clarity.apply(shadow, 1, 2.3, false);
  assert.ok(shadow[1] > 12 && shadow[0] - shadow[1] < 9);
  const move = new Uint8ClampedArray([23, 23, 23, 255]);
  clarity.apply(move, 1, 2.3, true);
  assert.equal(move[0], shadowCurve(2.3)[23]);
  const frame = new Uint8ClampedArray(6 * 4 * 4);
  for (let i = 0; i < 24; i++) {
    if (i % 6 >= 3) frame.fill(255, i * 4, i * 4 + 3);
    frame[4*i+3] = 255;
  }
  const copy = frame.slice();
  clarity.apply(frame, 6, 2.3, false);
  assert.deepEqual(frame, copy);
});

test("direct main chat questions request a camera frame, never a desktop action", () => {
  for (const text of ["What do you see?", "what you see", "MYRAA, what can you see right now?",
    "What is the camera showing?", "What am I holding?", "Describe the ESP32-CAM feed", "/see"]) {
    assert.equal(mainCameraIntent(text), "look", text);
  }
  for (const text of ["What do you see on my screen?", "Can you see the browser?", "Don't look at me",
    "Explain the phrase what do you see", "close Chrome", "do not move forward", "tell me about cameras",
    "what do you see and move forward", "move forward in my video"]) {
    assert.equal(mainCameraIntent(text), null, text);
  }
  assert.equal(mainCameraIntent("Turn on the ESP32-CAM light."), "light-on");
  assert.equal(mainCameraIntent("light off"), "light-off");
  assert.equal(mainCameraIntent("stop camera"), "close");
  for (const text of ["move forward", "move formad", "move the car forward", "turn left", "stop the motors"]) {
    assert.equal(mainCameraIntent(text), "motion", text);
  }
  assert.match(noDrive, /No motor controller/);
});

test("camera commands require direct user requests", () => {
  assert.equal(openCameraCommand("open my ESP32-CAM"), true);
  assert.equal(openCameraCommand("MYRAA, turn on the camera."), true);
  assert.equal(openCameraCommand("cam on"), true);
  assert.equal(openCameraCommand("do not turn on the camera"), false);
  assert.equal(openCameraCommand("turn on the camera light"), false);
  assert.equal(openCameraCommand("show me my live camera feed"), true);
  assert.equal(cameraCommand("switch to fast mode"), "320");
  assert.equal(cameraCommand("change to detail"), "1024");
  assert.equal(cameraCommand("switch to 800 × 600"), "800");
  assert.equal(cameraCommand("set resolution to best quality"), "1600");
  assert.equal(cameraCommand("switch to 1600 x 1200"), "1600");
  assert.equal(cameraCommand("switch to 1600 x 480"), null);
  assert.equal(openCameraCommand("/camera"), true);
  assert.equal(openCameraCommand("describe the camera"), false);
  assert.equal(cameraCommand("Please rotate the camera."), "rotate");
  assert.equal(cameraCommand("Brighten the view"), "brighten");
  assert.equal(cameraCommand("Switch to 320"), "320");
  assert.equal(cameraCommand("Set the resolution to 640 × 480."), "640");
  assert.equal(cameraCommand("Stop camera"), "close");
  assert.equal(cameraCommand("Turn on the camera light."), "light-on");
  assert.equal(cameraCommand("MYRAA, switch the LED off please."), "light-off");
  assert.equal(cameraCommand("light on"), "light-on");
  for (const text of ["Don't turn the light on", "light on and move", "Don't rotate the camera", "switch to 320 then move", "OK", "forward", "CAM1 640"]) {
    assert.equal(cameraCommand(text), null);
  }
});

test("camera questions use bounded JPEGs and fail clearly without a Gemini key", async () => {
  assert.equal(cameraImage(jpeg.toString("base64")), jpeg.toString("base64"));
  for (const value of [null, "", "not an image", "/9j/AA==", "/9j/" + "A".repeat(200000)]) {
    assert.equal(cameraImage(value), null);
  }
  const output: string[] = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(msg: string) { output.push(msg); },
    close() { this.emit("close"); },
  });
  await cameraConversation(ws as unknown as WebSocket, { model: "test", voice: "test" });
  assert.match(output[0], /Add your Gemini key/);
});

test("one frame per typed request, limited live sharing and commands only from spoken input", async t => {
  const clock = t.mock.method(Date, "now", () => 10_000);
  const live = new GoogleGenAI({ apiKey: "offline-test" }).live;
  const clientContent: unknown[] = [], realtime: unknown[] = [];
  const output: { type: string; text?: string; status?: string }[] = [];
  let receive!: (content: LiveServerMessage["serverContent"]) => void;
  let closed = false;
  t.mock.method(Object.getPrototypeOf(live), "connect", async (params: LiveConnectParameters) => {
    assert.equal(params.config?.tools, undefined);
    const detection = params.config?.realtimeInputConfig?.automaticActivityDetection;
    assert.equal(detection?.prefixPaddingMs, 180);
    assert.equal(detection?.silenceDurationMs, 420);
    receive = content => params.callbacks.onmessage({ serverContent: content } as LiveServerMessage);
    params.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
    return {
      sendClientContent: (msg: unknown) => clientContent.push(msg),
      sendRealtimeInput: (msg: unknown) => realtime.push(msg),
      close: () => { closed = true; },
    };
  });
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(msg: string) { output.push(JSON.parse(msg)); },
    close() { this.readyState = 3; this.emit("close"); },
  });
  await cameraConversation(ws as unknown as WebSocket, { model: "test", voice: "test", apiKey: "offline-test" });
  assert.deepEqual(output[0], { type: "status", status: "connected" });
  const image = jpeg.toString("base64");
  const video = { data: image, mimeType: "image/jpeg" };
  const text = "What is this?";
  ws.emit("message", JSON.stringify({ type: "text", text, image }));
  assert.deepEqual(clientContent, [{
    turns: [{ role: "user", parts: [{ inlineData: video }, { text }] }],
    turnComplete: true,
  }]);
  const frame = JSON.stringify({ type: "video", video: image });
  ws.emit("message", frame);
  assert.equal(realtime.length, 0);
  clock.mock.mockImplementation(() => 11_001);
  ws.emit("message", frame);
  ws.emit("message", frame);
  ws.emit("message", JSON.stringify({ audio: "AAAA" }));
  assert.deepEqual(realtime, [{ video }, { audio: { data: "AAAA", mimeType: "audio/pcm;rate=16000" } }]);
  receive({ outputTranscription: { text: "Close camera." }, turnComplete: true });
  receive({ inputTranscription: { text: "Rotate the " } });
  assert.equal(output.some(item => item.type === "cameraCommand"), false);
  receive({ inputTranscription: { text: "camera.", finished: true } });
  receive({ turnComplete: true });
  assert.deepEqual(output.filter(item => item.type === "cameraCommand"), [
    { type: "cameraCommand", text: "Rotate the camera." },
  ]);
  ws.close();
  assert.equal(closed, true);
});
