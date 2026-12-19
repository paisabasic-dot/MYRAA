import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MyraaAudioSession, PitchShifter } from "../src/lib/audio";
import { MicrophoneInput } from "../src/lib/microphone";
import { liveAudioParts } from "../voice/liveOutput";

test("chat and camera keep all PCM parts in order and drop cancelled audio", () => {
  const modelTurn = { parts: [
    { text: "first" },
    { inlineData: { data: "A", mimeType: "audio/pcm;rate=24000" } },
    { inlineData: { data: "image", mimeType: "image/jpeg" } },
    { inlineData: { data: "B" } },
  ] };
  assert.deepEqual([...liveAudioParts({ modelTurn })], ["A", "B"]);
  assert.deepEqual([...liveAudioParts({ modelTurn, interrupted: true })], []);
});

test("a strong delayed speaker signal does not interrupt, a separate voice does", () => {
  const events: string[] = [];
  const sent: Float32Array[] = [];
  const input = new MicrophoneInput(frame => sent.push(frame), event => events.push(event));
  const voice = (i: number) => 0.13 * Math.sin(i / 13 + Math.sin(i / 65)) + 0.07 * Math.cos(i / 6);
  const speaker = new Float32Array(8192);
  for (let i = 0; i < 30; i++) {
    const start = i * 384;
    for (let j = 0; j < speaker.length; j++) speaker[j] = voice(start + 384 - speaker.length + j);
    const echo = Float32Array.from({ length: 256 }, (_, j) => -0.75 * voice(start + 1.5 * j - 2425));
    input.duringPlayback(echo, speaker, true);
  }
  assert.deepEqual(events, []);
  assert.deepEqual(sent, []);
  for (let i = 0; i < 6; i++) {
    const user = Float32Array.from({ length: 256 }, (_, j) => 0.16 * Math.sin((i * 256 + j) / 4));
    input.duringPlayback(user, speaker, true);
  }
  assert.deepEqual(events, ["user_interrupted_myraa", "user_started_speaking"]);
  assert.ok(sent.length >= 6);
});

test("pitch adjustment plays the final samples once and clears delayed audio on interruption", () => {
  const shifter = new PitchShifter(1.1);
  const syllable = new Float32Array(2400);
  syllable.fill(0.2, 2350);
  shifter.process(syllable);
  assert.ok(shifter.drain()?.some(v => v > 0.1));
  assert.equal(shifter.drain(), null);
  shifter.process(syllable);
  shifter.reset();
  assert.ok(shifter.process(new Float32Array(2400)).every(v => v === 0));
});

// Drive a real MyraaAudioSession with deterministic Web Audio and network clocks.
async function connected(t: TestContext, bargeIn = true) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const states: string[] = [], captions: string[] = [];
  const sent: { audio?: string; event?: string }[] = [];
  const sources: Source[] = [];
  let now = 0;
  let socket!: Socket;
  let process!: { onaudioprocess?: (event: object) => void };
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onmessage!: (event: {data: string}) => void;
    constructor() { socket = this; }
    send(data: string) { sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }
  class Source {
    time = -1;
    stopped = false;
    onended!: () => void;
    connect() {}
    start(time: number) { this.time = time; }
    stop() { this.stopped = true; }
  }
  const node = { connect() {}, disconnect() {} };
  class Context {
    state = "running";
    get currentTime() { return now; }
    createGain() { return node; }
    createAnalyser() { return { ...node, getFloatTimeDomainData: (out: Float32Array) => out.fill(0) }; }
    createBuffer(_: number, length: number, sampleRate: number) {
      return { sampleRate, duration: length / sampleRate, getChannelData: () => new Float32Array(length) };
    }
    createBufferSource() {
      const source = new Source();
      sources.push(source);
      return source;
    }
    createMediaStreamSource() { return node; }
    createBiquadFilter() { return { ...node, frequency: {}, Q: {} }; }
    createScriptProcessor() { return process = { ...node, onaudioprocess: undefined }; }
    close() { this.state = "closed"; }
  }
  function mock(key: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  mock("WebSocket", Socket);
  mock("window", { AudioContext: Context, location: { protocol: "http:", host: "localhost" }, btoa, atob });
  mock("navigator", { mediaDevices: { getUserMedia: async () => ({
    getAudioTracks: () => [{ readyState: "live" }], getTracks: () => [],
  }) } });
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: () => ({ voice: { bargeIn } }) }));
  const session = new MyraaAudioSession({
    onError: assert.fail, onStateChange: s => states.push(s), onToolCall() {},
    onTranscription: (_, text) => captions.push(text),
  });
  await session.connect(true);
  t.after(() => session.disconnect());
  const receive = (type: string, payload = {}) => socket.onmessage({ data: JSON.stringify({ type, ...payload }) });
  receive("status", { status: "connected" });
  const audio = Buffer.alloc(4800, 30).toString("base64"); // 100 ms
  const mic = (value: number, count: number) => {
    const frame = new Float32Array(256).fill(value);
    for (let i = 0; i < count; i++) process.onaudioprocess!({ inputBuffer: { getChannelData: () => frame } });
  };
  return {
    session, states, sent, captions, sources, receive, mic,
    time: (seconds: number) => { now = seconds; },
    play: () => receive("audio", { audio }),
  };
}

test("uneven packets stay contiguous from clock zero, and server completion lets the queue drain", async t => {
  const s = await connected(t);
  for (const arrival of [0, 0.17, 0.33, 0.37, 0.41]) {
    s.time(arrival);
    s.play();
  }
  const lead = s.sources[0].time;
  assert.ok(lead > 0.13 && lead < 0.2);
  s.sources.forEach((source, i) => assert.ok(Math.abs(source.time - lead - i / 10) < 1e-8));
  s.receive("turnComplete");
  for (const source of s.sources) {
    assert.equal(s.session.getState(), "speaking");
    assert.equal(source.stopped, false);
    s.time(source.time + 0.1);
    source.onended();
  }
  s.mic(0.09, 4);
  assert.equal(s.sent.length, 0);
  t.mock.timers.tick(130);
  assert.equal(s.session.getState(), "speaking");
  s.mic(0, 2);
  assert.equal(s.sent.length, 0);
  t.mock.timers.tick(60);
  assert.equal(s.session.getState(), "listening");
  s.mic(0, 1);
  assert.equal(s.sent.length, 1);
});

test("the mic remains protected between packets and a stalled stream refills with bounded headroom", async t => {
  const s = await connected(t);
  s.play();
  for (let i = 0; i < 5; i++) {
    const current = s.sources[i];
    s.time(current.time + 0.1);
    current.onended();
    t.mock.timers.tick(260);
    s.mic(0.05, 4);
    s.mic(0, 10);
    assert.equal(s.sent.length, 0);
    const arrival = current.time + 0.36;
    s.time(arrival);
    s.play();
    const lead = s.sources[i + 1].time - arrival;
    assert.ok(lead >= 0.2 && lead < 0.4);
  }
  assert.deepEqual(s.states, ["connecting", "listening", "speaking"]);
});

test("a microphone pause cannot revive a cancelled reply and the next reply still plays", async t => {
  const s = await connected(t);
  s.play();
  s.play();
  s.mic(0.085, 6);
  assert.ok(s.sources.every(source => source.stopped));
  assert.equal(s.session.getState(), "listening");
  s.mic(0, 22);
  assert.equal(s.sent.at(-2)?.audio !== undefined, true);
  assert.deepEqual(s.sent.filter(p => p.event).map(p => p.event),
    ["user_interrupted_myraa", "user_started_speaking", "user_stopped_speaking"]);
  s.play();
  s.receive("transcription", { role: "model", text: "obsolete" });
  assert.equal(s.sources.length, 2);
  assert.deepEqual(s.captions, []);
  s.receive("interrupted");
  s.receive("turnComplete");
  s.play();
  s.sources[0].onended();
  t.mock.timers.tick(700);
  assert.equal(s.sources.length, 3);
  assert.equal(s.session.getState(), "speaking");
  assert.deepEqual(s.states, ["connecting", "listening", "speaking", "listening", "speaking"]);
  s.receive("turnComplete");
  s.mic(0.08, 6); // interrupt after generation ended but before playback finished
  s.play();
  assert.equal(s.sources.length, 4);
  assert.equal(s.sources[3].stopped, false);
});

test("disabling speech interruptions blocks all mic frames through playback and restores listening", async t => {
  const s = await connected(t, false);
  s.play();
  s.mic(0.25, 20);
  s.sources[0].onended();
  s.mic(0.25, 10);
  assert.deepEqual(s.sent, []);
  s.receive("turnComplete");
  t.mock.timers.tick(190);
  s.mic(0.01, 1);
  assert.equal(s.sent.length, 1);
  assert.ok(s.sent[0].audio);
});

