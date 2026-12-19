import assert from "node:assert/strict";
import test from "node:test";
import type { CharacterSystem } from "../src/character/core/CharacterSystem";
import { bindPortraitControls, wheelZoomDelta } from "../src/character/core/portraitControls";
import { api } from "../src/lib/appApi";
import { loadSettings, saveSettings } from "../src/lib/settingsStore";
import { applyAiriIdle, applyAiriReaction } from "../src/character/animation/airi/playback";
import { reactionForReply, REACTIONS, REACTION_MS } from "../src/character/animation/reactions";
import { expressionForEmotion } from "../src/character/face/ExpressionLibrary";
import { LipSync } from "../src/character/face/LipSync";
import { importDefaults } from "../src/character/config/importDefaults";
import { measureSpeech, SpeechTrack, type SpeechPacket } from "../src/lib/speechTrack";
import { MyraaAudioSession } from "../src/lib/audio";
import { createMicProcessor, MicrophoneInput, MIC_RATE } from "../src/lib/microphone";
import { PerformanceController } from "../src/character/animation/PerformanceController";
import { applyHandPose } from "../src/character/animation/HandPose";
import type { BoneMap } from "../src/character/config/types";
import type { PoseBuffer } from "../src/character/animation/PoseBuffer";
import clips from "../src/character/animation/airi/clips.json";

test("mic preserves quiet initial speech in order and forgets buffered frames on disconnect", () => {
  const packets: Float32Array[] = [];
  const mic = new MicrophoneInput(frame => packets.push(frame), () => {});
  const soft = Float32Array.from({ length: 256 }, (_, i) => Math.sin(i / 7) * 0.002);
  const loud = soft.map(x => x * 40);
  mic.buffer(soft);
  mic.buffer(loud);
  assert.equal(packets.length, 0);
  mic.flush();
  mic.flush();
  mic.push(soft, null);
  assert.deepEqual(packets, [soft, loud, soft]);
  mic.buffer(loud);
  mic.reset();
  mic.flush();
  assert.equal(packets.length, 3);
  packets.length = 0;
  for (let i = 0; i < 600; i++) mic.buffer(soft);
  mic.flush();
  assert.equal(packets.length * soft.length, 6 * MIC_RATE);
});

test("mic ignores brief playback leakage and interrupts on sustained speech with the first consonant intact", () => {
  const events: string[] = [];
  const sent: Float32Array[] = [];
  const mic = new MicrophoneInput(frame => sent.push(frame), name => events.push(name));
  const echo = new Float32Array(256).fill(0.009);
  const speech = new Float32Array(256).fill(0.039);
  const quiet = new Float32Array(256);
  const onset = new Float32Array(256).fill(0.013);
  for (let i = 0; i < 12; i++) mic.push(echo, 0.1);
  mic.push(speech, 0.1);
  mic.push(onset, 0.1);
  mic.push(speech, 0.1);
  mic.push(speech, 0.1);
  mic.push(speech, 0.1);
  assert.deepEqual(sent, []);
  assert.deepEqual(events, []);
  for (let i = 0; i < 3; i++) mic.push(speech, 0.1);
  assert.deepEqual(events, ["user_interrupted_myraa", "user_started_speaking"]);
  assert.deepEqual(sent.slice(-7), [onset, speech, speech, speech, speech, speech, speech]);
  assert.equal(sent.length, 10);
  for (let i = 0; i < 20; i++) mic.push(quiet, null);
  assert.equal(events.at(-1), "user_stopped_speaking");
  assert.equal(events.length, 3);
});

test("a syllable can start in the last playback frame without clipping", () => {
  const frames: Float32Array[] = [];
  const mic = new MicrophoneInput(frame => frames.push(frame), () => {});
  const first = new Float32Array(256).fill(0.026);
  const next = new Float32Array(256).fill(0.019);
  mic.push(first, 0.05);
  mic.push(next, null);
  assert.deepEqual(frames, [first, next]);
});

test("the compatibility mic keeps its own copy of each 16 ms frame", async () => {
  const frames: Float32Array[] = [];
  const context = {
    createScriptProcessor(size: number, input: number, output: number) {
      assert.equal(size / MIC_RATE, 0.016);
      assert.equal(input, 1);
      assert.equal(output, 1);
      return {};
    },
  } as unknown as AudioContext;
  const node = await createMicProcessor(context, frame => frames.push(frame), assert.fail);
  assert.ok("onaudioprocess" in node);
  const data = new Float32Array(256).fill(0.25);
  node.onaudioprocess!({ inputBuffer: { getChannelData: () => data } } as unknown as AudioProcessingEvent);
  data.fill(0);
  assert.equal(frames[0][0], 0.25);
});

test("cancelling a pending mic request releases late permission and cannot disconnect a new typed session", async t => {
  let grant!: (stream: object) => void;
  let requested = 0, stopped = 0;
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onmessage?: (e: {data: string}) => void;
    onclose?: () => void;
    constructor() { sockets.push(this); }
    close() { this.readyState = 3; }
    send() {}
  }
  class Context {
    state = "running";
    createGain() { return { connect() {} }; }
    createAnalyser() { return { connect() {} }; }
    createScriptProcessor() { return {}; }
    close() { this.state = "closed"; }
  }
  const mock = (key: string, value: unknown) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  };
  mock("window", { location: { host: "localhost", protocol: "http:" }, AudioContext: Context });
  mock("WebSocket", Socket);
  mock("navigator", { mediaDevices: { getUserMedia() {
    requested++;
    return new Promise<object>(resolve => { grant = resolve; });
  } } });
  t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const session = new MyraaAudioSession({
    onStateChange() {}, onError: assert.fail, onTranscription() {}, onToolCall() {},
  });
  const first = session.connect(true);
  const close = sockets[0].onclose!;
  sockets[0].onmessage!({ data: JSON.stringify({ type: "status", status: "connected" }) });
  assert.equal(session.getState(), "connecting");
  session.disconnect();
  await session.connect(false);
  sockets[1].onmessage!({ data: JSON.stringify({ type: "status", status: "connected" }) });
  close();
  grant({ getTracks: () => [{ stop() { stopped++; } }] });
  await first;
  assert.equal(requested, 1);
  assert.equal(stopped, 1);
  assert.equal(session.getState(), "listening");
  session.disconnect();
});

test("brief thinking pauses leave the arm down and a longer reach eases in and out", () => {
  const actor = new PerformanceController();
  const bones = new Proxy({} as BoneMap, { get: (_, slot) => slot });
  let elbow = 0;
  const pose = {
    addEuler(name: string, _x: number, _y: number, z: number, weight = 1) {
      if (name === "elbowR") elbow += z * weight;
    },
    addTranslation() {},
  } as unknown as PoseBuffer;
  const angles: number[] = [];
  for (let i = 0; i < 180; i++) {
    elbow = 0;
    const activity = i < 8 ? "thinking" : i < 35 ? "listening" : i < 90 ? "thinking" : "talking";
    actor.update({ delta: 1 / 30, activity, speechOpenness: i % 2, emotion: "idle", pose, bones });
    angles.push(elbow);
  }
  assert.ok(Math.max(...angles.slice(0, 45).map(Math.abs)) < 0.04);
  assert.ok(angles[89] > 2.3);
  assert.ok(Math.abs(angles[140]) < 0.04);
  for (let i = 1; i < angles.length; i++) {
    assert.ok(Math.abs(angles[i] - angles[i - 1]) < 0.2);
  }
});

test("the bundled fingers fold toward each palm without twisting lengthwise", () => {
  const bones = { wristL: "J_Bip_L_Hand", wristR: "J_Bip_R_Hand", middle1L: "left", middle1R: "right" } as BoneMap;
  const turns: number[] = [];
  const pose = {
    addEuler(name: string, x: number, _y: number, z: number) {
      if (!name) return;
      assert.equal(x, 0);
      turns.push(z);
    },
  } as PoseBuffer;
  applyHandPose(pose, bones, "left", "point");
  applyHandPose(pose, bones, "right", "point");
  assert.ok(turns[0] < 0);
  assert.equal(turns[0], -turns[1]);
});

test("stream gaps do not restart the speaking gesture, and interrupt cancels pending playback", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { atob } });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const events: string[] = [];
  const session = new MyraaAudioSession({
    onStateChange: state => events.push(state), onError: assert.fail, onTranscription() {}, onToolCall() {},
  });
  const player = session as unknown as {
    outputAudioCtx: object; outputGainNode: object; playAudioPCMChunk(data: string): void; handleInterruption(): void;
  };
  const sources: { onended?: () => void }[] = [];
  player.outputGainNode = {};
  player.outputAudioCtx = {
    currentTime: 1, state: "running",
    createBuffer: () => ({ duration: 0.1, sampleRate: 24000, getChannelData: () => new Float32Array(2400) }),
    createBufferSource: () => {
      const source = { connect() {}, start() {}, stop() {}, onended: undefined };
      sources.push(source);
      return source;
    },
  };
  const play = () => player.playAudioPCMChunk(Buffer.alloc(4800).toString("base64"));
  play();
  sources[0].onended!();
  t.mock.timers.tick(80);
  play();
  t.mock.timers.tick(100);
  assert.deepEqual(events, ["speaking"]);
  sources[1].onended!();
  t.mock.timers.tick(130);
  assert.equal(session.getState(), "speaking");
  t.mock.timers.tick(370);
  assert.equal(session.getState(), "listening");
  play();
  player.handleInterruption();
  sources[2].onended!();
  t.mock.timers.tick(150);
  assert.deepEqual(events, ["speaking", "listening", "speaking", "listening"]);
  assert.equal(session.speech.read(), null);
});

// 100 ms at the playback rate, with controllable volume and resonances.
function voice(amplitude: number, ...frequencies: number[]) {
  return Float32Array.from({ length: 2400 }, (_, i) =>
    frequencies.reduce((sum, hz) => sum + amplitude * Math.sin(2 * Math.PI * hz * i / 24000), 0));
}

test("speech cues distinguish vowel shapes and damp hums and high-frequency consonants", () => {
  const vowel = measureSpeech(voice(0.12, 780, 1400), 24000);
  const front = measureSpeech(voice(0.12, 330, 2550), 24000);
  const round = measureSpeech(voice(0.12, 220, 900), 24000);
  assert.ok(vowel.open > 0.8 && vowel.articulation > 0.8);
  assert.ok(front.front > 0.75 && front.rounded < 0.25);
  assert.ok(round.rounded > 0.75 && round.front < 0.25);
  for (const hz of [220, 5600]) {
    assert.ok(measureSpeech(voice(0.17, hz), 24000).articulation < 0.2);
  }
});

test("queued audio opens and closes the jaw on syllables, pauses and interruptions", () => {
  for (const fps of [24, 60]) {
    let time = 0;
    const track = new SpeechTrack(() => time);
    const lips = new LipSync(importDefaults.lipSync);
    const vowel = voice(0.12, 780, 1400);
    const quiet = voice(0.019, 780, 1400);
    track.schedule(vowel, 24000, 0.2);
    track.schedule(quiet, 24000, 0.3);
    track.schedule(new Float32Array(2400), 24000, 0.4);
    track.schedule(vowel, 24000, 0.7);
    track.schedule(vowel, 24000, 0.8);
    const openings: number[] = [];
    for (let i = 0; i < fps; i++) {
      time = i / fps;
      if (i === Math.ceil(0.76 * fps)) track.clear();
      const v = lips.update(null, 1 / fps, true, track);
      const total = v.a + v.e + v.i + v.o + v.u;
      assert.ok(total >= 0 && total <= importDefaults.lipSync.maxWeight + 1e-6);
      openings.push(v.openness);
    }
    const at = (t: number) => openings[Math.round(t * fps)];
    assert.equal(at(0.1), 0);
    assert.ok(at(0.25) > 0.75);
    assert.ok(at(0.35) > 0 && at(0.35) < 0.5);
    assert.ok(at(0.46) < 0.05);
    assert.equal(at(0.6), 0);
    assert.ok(at(0.72) > 0.6);
    assert.equal(at(0.95), 0);
    assert.equal(lips.update(null, 1 / fps, true).openness, 0);
  }
});

test("desktop speech uses the playback clock, catches up mid-reply and clears without copying audio", () => {
  let time = 2;
  const source = new SpeechTrack(() => time);
  const pcm = voice(0.12, 780, 1400);
  source.schedule(pcm, 24000, 2.1);
  source.schedule(pcm, 24000, 2.4);
  time = 2.3;
  const packets: (SpeechPacket | null)[] = [];
  const stop = source.mirror(packet => packets.push(packet));
  assert.equal(packets.length, 1);
  const packet = packets[0]!;
  assert.deepEqual(Object.keys(packet).sort(), ["duration", "frames", "start"]);
  assert.equal(packet.frames.length, 5);
  let clock = packet.start - 0.1;
  const desktop = new SpeechTrack(() => clock);
  desktop.receive(structuredClone(packet));
  assert.equal(desktop.read(), null);
  clock += 0.12;
  time += 0.12;
  assert.deepEqual(desktop.read(), source.read());
  source.schedule(pcm, 24000, 2.5);
  assert.equal(packets.length, 2);
  source.clear();
  assert.equal(packets[2], null);
  desktop.receive(packets[2]);
  assert.equal(desktop.read(), null);
  stop();
  source.schedule(pcm, 24000, 2.6);
  assert.equal(packets.length, 3);
});

test("Dark Cinematic replaces the old default and each scene choice survives reload", t => {
  let saved = JSON.stringify({ animations: false });
  const localStorage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => { saved = value; },
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });
  t.after(() => { Reflect.deleteProperty(globalThis, "window"); });
  t.mock.method(globalThis, "fetch", async () => Response.json({}));

  assert.equal(loadSettings().background, "cinematic");
  saved = JSON.stringify({ animations: false, background: "twilight" });
  assert.equal(loadSettings().background, "twilight");
  saved = JSON.stringify({ animations: false, background: "aurora", characterShine: 27 });
  assert.equal(loadSettings().background, "cinematic");
  assert.equal(loadSettings().characterShine, 27);
  saveSettings({ background: "twilight" });
  assert.equal(loadSettings().background, "twilight");
  assert.equal(loadSettings().animations, false);
  saveSettings({ background: "aurora" });
  assert.equal(loadSettings().background, "aurora");
  saveSettings({ background: "cinematic" });
  assert.equal(loadSettings().background, "cinematic");
  assert.equal(loadSettings().animations, false);
  saved = JSON.stringify({ background: "missing" });
  assert.equal(loadSettings().background, "cinematic");
});

test("reply reactions match words and punctuation, including split cues", () => {
  assert.equal(reactionForReply("Show the download history."), "idle");
  assert.equal(reactionForReply("That's ama"), "idle");
  assert.equal(reactionForReply("That's ama" + "zing!"), "excited");
  assert.equal(reactionForReply("I’m not happy about this."), "sad");
  assert.equal(reactionForReply("That sounds frustrating."), "angry");
  assert.equal(reactionForReply("What do you mean?"), "confused");
  assert.equal(reactionForReply("Want to try this?"), "curious");
  assert.equal(reactionForReply("Let me check."), "thinking");
  assert.equal(reactionForReply("Hello!"), "happy");
  assert.equal(reactionForReply("😳"), "embarrassed");
});

test("all reaction clips animate the upper body once and leave the root and feet alone", () => {
  const bones = new Proxy({} as BoneMap, { get: (_, name) => name });
  const joints = new Set<string>();
  const pose = {
    addEuler(name: string, x: number, y: number, z: number, weight: number) {
      assert.ok([x, y, z, weight].every(Number.isFinite));
      if (Math.hypot(x, y, z) * weight > 0.0001) joints.add(name);
    },
  } as PoseBuffer;
  for (const name of REACTIONS) {
    assert.equal(expressionForEmotion(name), name);
    assert.ok(clips[name].duration <= REACTION_MS / 1000);
    joints.clear();
    for (let i = 0; i < 90; i++) applyAiriReaction(name, i / 30, 1, pose, bones);
    assert.ok(joints.has("head") && joints.has("upperBody2"), name);
    assert.ok([...joints].every(slot => /^(head|upperBody2|arm[LR]|elbow[LR])$/.test(slot)));
    joints.clear();
    applyAiriReaction(name, clips[name].duration, 1, pose, bones);
    applyAiriReaction(name, clips[name].duration + 1, 1, pose, bones);
    assert.equal(joints.size, 0);
  }
  applyAiriIdle(4.5, 1, pose, bones);
  assert.ok(joints.has("head") && joints.has("neck"));
  for (const samples of Object.values(clips.idle.tracks)) {
    assert.deepEqual(samples.slice(0, 3), samples.slice(-3));
  }
});

test("wheel zoom normalizes line and page deltas and reverses a zoom without drift", () => {
  const zoom = (deltaY: number, deltaMode = 0, distance = 23) =>
    wheelZoomDelta({ deltaY, deltaMode }, distance, 720);
  assert.equal(zoom(3, 1), zoom(48));
  assert.equal(zoom(1, 2), zoom(240));
  const near = 23 + zoom(-100);
  assert.ok(near < 23);
  assert.ok(Math.abs(near + zoom(100, 0, near) - 23) < 1e-8);
});

test("portrait controls distinguish character taps, background, drag, double-click and cloth", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = new EventTarget();
  let captured: number | null = null;
  const canvas = Object.assign(new EventTarget(), {
    ownerDocument: { defaultView: host },
    style: { cursor: "", touchAction: "" },
    clientWidth: 900, clientHeight: 700,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 900, height: 700 }),
    setPointerCapture: (id: number) => { captured = id; },
    hasPointerCapture: (id: number) => captured === id,
    releasePointerCapture: () => { captured = null; },
  });
  const moves: number[][] = [];
  const reactions: string[] = [];
  let cloth = false, zoom = 0, resets = 0;
  const system = {
    stage: { element: canvas, orbit: { distance: 23 } },
    isViewLocked: false,
    alphaAt: (x: number) => x < 50 ? 0 : 255,
    slotScreenY: () => 200,
    orbitBy: (x: number, y: number) => moves.push([x, y]),
    zoomPortraitBy: (delta: number) => { zoom += delta; },
    resetView: () => { resets++; },
    grabClothAt: () => (cloth = true),
    dragClothTo: () => assert.ok(cloth),
    releaseCloth: () => { cloth = false; },
  };
  const dispose = bindPortraitControls(system as unknown as CharacterSystem, true, cue => reactions.push(cue));
  const fire = (type: string, props: Record<string, unknown> = {}) => canvas.dispatchEvent(
    Object.assign(new Event(type, { cancelable: true }), {
      pointerId: 1, isPrimary: true, button: 0, clientX: 100, clientY: 100, ...props,
    }),
  );

  const tap = (clientX: number, clientY: number) => {
    fire("pointerdown", { clientX, clientY });
    fire("pointerup", { clientX, clientY });
  };
  tap(10, 100);
  t.mock.timers.tick(300);
  tap(100, 100);
  t.mock.timers.tick(300);
  tap(100, 300);
  t.mock.timers.tick(300);
  assert.deepEqual(reactions, ["happy", "surprised"]);

  fire("pointerdown");
  assert.equal(captured, 1);
  assert.equal(cloth, false);
  fire("pointermove", { pointerId: 2, clientX: 200 });
  fire("pointermove", { clientX: 150, clientY: 120 });
  assert.equal(moves.length, 1);
  assert.ok(moves[0][0] < 0 && moves[0][1] > 0);
  host.dispatchEvent(new Event("blur"));
  assert.equal(captured, null);
  fire("pointerdown", { shiftKey: true });
  assert.equal(cloth, true);
  fire("pointermove");
  fire("pointercancel");
  assert.equal(cloth, false);
  assert.equal(moves.length, 1);

  fire("wheel", { deltaY: -100 });
  assert.ok(zoom < 0);
  tap(100, 100);
  tap(100, 100);
  fire("dblclick");
  t.mock.timers.tick(300);
  assert.equal(reactions.length, 2);
  assert.equal(resets, 1);
  system.isViewLocked = true;
  fire("pointerdown");
  assert.equal(captured, null);
  dispose();
  fire("dblclick");
  assert.equal(resets, 1);
});

test("simultaneous model catalogue reads share a request and a failure allows a fresh retry", async t => {
  const catalogue = { models: [], providers: [], selection: { brain: "auto", background: "auto", live: "auto" } };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(catalogue));
  fetch.mock.mockImplementationOnce(async () => Response.json({ error: "Unavailable" }, { status: 503 }));
  const first = api.models();
  const second = api.models();
  assert.equal(first, second);
  await assert.rejects(first, /Unavailable/);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementationOnce(async () => Response.json({ models: [] }));
  await assert.rejects(api.models(), /incomplete/);
  assert.deepEqual(await api.models(), catalogue);
  assert.equal(fetch.mock.callCount(), 3);
});
