import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CancellationScope } from "../agent/cancellation";
import { PerceptionEngine, type AgentCall } from "../agent/perception/engine";
import { compilePlannerRequest, StepPlanner, type PlannerInput } from "../agent/planner/stepPlanner";
import { publicTaskView, TERMINAL_STATES } from "../agent/taskSession";
import { windowsHands, type HandsCall, type HandsRequest } from "../native/roamiesHands";
import { MyraaRuntime } from "../runtime/myraaRuntime";
import { desktopGoal, notepadLiteral, youtubeRequest, YOUTUBE_HOME } from "../shared/desktopRequests";
import { VoiceYouTubeTurn } from "../voice/browserShortcut";
import { parseYouTubeResults, resolveYouTubeVideo } from "../agent/actions/youtubeSearch";
import { TaskHud } from "../src/components/TaskHud";
import type { TaskView } from "../src/lib/appApi";

const goal = "open notepad and write motu patlu";
const win = { hwnd: 477, pid: 814, process: "notepad.exe", title: "Untitled - Notepad", foreground: true, rect: { left: 0, top: 0, right: 600, bottom: 400 } };

async function waitUntil(predicate: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await delay(15);
  }
  assert.fail("Task did not reach the expected state.");
}

const browser = { hwnd: 848, pid: 99, process: "msedge.exe", title: "YouTube - Edge", minimized: false };
function harness(hands?: HandsCall, youtubeForeground = () => browser, destination = YOUTUBE_HOME,
  lookup?: typeof resolveYouTubeVideo) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-hands-"));
  const calls: string[] = [];
  const callAgent: AgentCall = async (tool, args) => {
    calls.push(tool);
    switch (tool) {
      case "openWebsite":
        assert.equal(args.url, destination);
        return { ok: true, result: { result: "Opened YouTube" } };
      case "inspectUi": return { ok: true, result: { window: win, elements: [], snapshot_id: "fresh" } };
      case "listVisibleWindows": return { ok: true, result: { windows: [win] } };
      case "openApplication": return { ok: true, result: { result: "Opened Notepad" } };
      case "observeDesktopState": return { ok: true, result: { observation: { active_window: win, visible_windows: [{ ...win, bounds: win.rect }] } } };
      default: return { ok: false, error: "Unavailable in fixture" };
    }
  };
  const runtime = new MyraaRuntime({ dataDir, callAgent, hands, youtubeForeground, resolveYouTubeVideo: lookup, getSecret: () => undefined,
    setSecret: () => {}, remember: async () => {}, recall: async () => [] });
  return { ...runtime, calls, callAgent };
}

test("short literal dictation uses the task queue, open-ended work still goes to the planner", () => {
  assert.equal(desktopGoal(goal), goal);
  assert.equal(notepadLiteral(goal), "motu patlu");
  assert.equal(notepadLiteral('Open Notepad, type "नमस्ते 🌍"'), "नमस्ते 🌍");
  assert.equal(notepadLiteral("open notepad and write a story"), null);
  assert.equal(notepadLiteral("open notepad and write hi then save it"), null);
  assert.equal(desktopGoal("tell me about notepad"), null);
  assert.equal(desktopGoal("/pc hover over Help"), "hover over Help");
});

const spoken = "open youtube and play first video and if ads come then skips it";
const video = "AbC_1234-xy";

test("YouTube direct commands preserve skip intent and leave complex goals alone", () => {
  assert.equal(desktopGoal(spoken), spoken);
  assert.equal(desktopGoal(spoken, false), null);
  assert.equal(desktopGoal("open youtube", false), null);
  for (const text of [spoken, "Open YouTube, play the first video and skip any ads.", "Play the first video on YouTube and if an ad appears skip it",
      "Open YouTube and play the first video. Skip ads if possible.", "Open YouTube and play the first video, and if there are ads skip them."]) {
    assert.deepEqual(youtubeRequest(text), { first: true, skipAds: true }, text);
  }
  assert.deepEqual(youtubeRequest("open YouTube"), { first: false, skipAds: false });
  assert.deepEqual(youtubeRequest("Can you open You Tube and play the 1st video?"), { first: true, skipAds: false });
  for (const text of ["don't open YouTube", "open youtube and play the first video about music", "Play my first YouTube video",
      "Open Youtube and play first video then share it", "what is the first video on youtube?", "open YouTube and skip ads on all videos"]) {
    assert.equal(youtubeRequest(text), null, text);
  }
});

test("short spoken titles preserve intent and do not hijack other play commands", () => {
  for (const phrase of ["play motu patlu", "Hey Myraa, play Motu Patlu!", "Please play Motu Patloo.",
    "Play Mo tu Pat lu.", "Play Motu and Patlu", 'play "Motu Patlu"', "Play Motu-Patlu please"]) {
    assert.deepEqual(youtubeRequest(phrase), { first: true, skipAds: false, query: "motu patlu" }, phrase);
    assert.equal(desktopGoal(phrase), phrase);
    assert.equal(desktopGoal(phrase, false), null);
  }
  assert.equal(youtubeRequest("play मोटू पतलू")?.query, "मोटू पतलू");
  assert.equal(youtubeRequest("play Motu Patlu and skip ads")?.skipAds, true);
  for (const phrase of ["don't play Motu Patlu", "play", "play it", "play chess", "play my playlist",
      "play Motu Patlu on Spotify", "play Motu Patlu then close the tab", "play Motu Patlu and send the link",
      "play https://example.com", "play a game", "can you tell me how to play motu patlu"]) {
    assert.equal(youtubeRequest(phrase), null, phrase);
  }
});

test("structured YouTube search ignores untrusted IDs and picks a matching regular result", async t => {
  const result = (videoId: string, title: string) => ({ videoRenderer: {
    videoId, title: { runs: [{ text: title }, { text: " | Full episode" }] },
    navigationEndpoint: { watchEndpoint: { videoId }, commandMetadata: { webCommandMetadata: { url: "/watch?v=" + videoId } } },
  } });
  const page = { contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [
    { itemSectionRenderer: { contents: [{ adSlotRenderer: { videoId: "99999999999" } }] } },
    { itemSectionRenderer: { contents: [
      result("12345678901", "Unrelated video"), result("evil&id=tmp", "Motu Patlu"),
      { videoRenderer: { videoId: "98765432101", title: { simpleText: "Motu Patlu" } } },
      result(video, "Motu Patlu"), result(video, "Motu Patlu"),
    ] } },
  ] } } } } };
  const html = "<script>var ytInitialData = " + JSON.stringify(page) + ";</script>";
  assert.deepEqual(parseYouTubeResults(html).map(r => r.videoId), ["12345678901", video]);
  assert.deepEqual(parseYouTubeResults('{"videoId":"98765432101"}'), []);
  assert.deepEqual(parseYouTubeResults("<script>var ytInitialData = {broken};</script>"), []);
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    assert.ok(url.startsWith("https://www.youtube.com/results?search_query="));
    assert.equal(opts.redirect, "error");
    assert.equal(opts.credentials, "omit");
    return new Response(html);
  });
  const signal = new AbortController().signal;
  assert.equal(await resolveYouTubeVideo("motu patlu", signal), video);
  assert.equal(await resolveYouTubeVideo("another show", signal), undefined);
});

test("play motu patlu navigates once to the watch URL and confirms the same player, without a thumbnail click", async () => {
  let lookups = 0;
  const requests: HandsRequest[] = [];
  const h = harness(async req => {
    requests.push(req);
    assert.ok(req.op === "youtube" && req.video === video && !req.skip);
    if (requests.length === 1) return { ok: true, playback: "outside" };
    return { ok: true, playback: req.play ? "resumed" : "playing" };
  }, () => ({ ...browser, title: requests.length ? "Motu Patlu - YouTube" : "Loading…" }),
    "https://www.youtube.com/watch?v=" + video + "&autoplay=1", async query => {
      lookups++;
      assert.equal(query, "motu patlu");
      return video;
    });
  const turn = new VoiceYouTubeTurn(goal => h.manager.start(goal, "voice").id);
  turn.finished("Play Motu Patlu.");
  const id = turn.route("startTask", { goal: "play motu patlu on youtube" }, "Play Motu Patlu.")!.taskId;
  turn.finished("Play Motu Patlu.");
  assert.equal(turn.route("searchYouTube", { query: "Motu Patlu" }, "Play Motu Patlu.")?.taskId, id);
  assert.equal(turn.route("openWebsite", { url: "https://www.youtube.com/results?search_query=motu+patlu" }, "Play Motu Patlu.")?.taskId, id);
  const session = h.tasks.get(id)!;
  await waitUntil(() => TERMINAL_STATES.has(session.state));
  assert.equal(session.state, "completed", session.error || "");
  assert.equal(session.actions.at(-1)?.verification?.passed, true);
  assert.equal(session.usage.modelCalls + session.usage.visionCalls, 0);
  assert.equal(lookups, 1);
  assert.equal(requests.length, 3);
  assert.equal(h.tasks.list().length, 1);
  assert.deepEqual(h.calls, ["openWebsite"]);
});

test("short playback obeys permissions and stop while a search is pending", async () => {
  let lookups = 0;
  const h = harness(async () => assert.fail("unexpected playback"), undefined, undefined, async (_query, signal) => {
    lookups++;
    return new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  await h.permissions.setDecision("BROWSE_WEB", "deny");
  const denied = h.manager.start("play motu patlu", "voice");
  await waitUntil(() => TERMINAL_STATES.has(denied.state));
  assert.equal(denied.state, "failed");
  assert.equal(lookups, 0);
  await h.permissions.setDecision("BROWSE_WEB", "allow");
  const session = h.manager.start("play motu patlu", "voice");
  await waitUntil(() => lookups === 1);
  h.manager.stopAll();
  await waitUntil(() => h.manager.activeTaskId === null);
  assert.equal(session.state, "cancelled");
  assert.deepEqual(h.calls, []);
});

test("named playback opens one encoded search, follows the video through a title change and verifies it locally", async () => {
  const goal = "open youtube and play motu patlu";
  assert.equal(desktopGoal(goal), goal);
  for (const text of [goal, "Play Motu Patlu on YouTube", "Please open YouTube and play “Motu Patlu”.",
    "Search YouTube for Motu Patlu and play it."]) {
    assert.deepEqual(youtubeRequest(text), { first: true, skipAds: false, query: "motu patlu" });
  }
  assert.deepEqual(youtubeRequest(goal + " and skip ads"), { first: true, skipAds: true, query: "motu patlu" });
  assert.equal(youtubeRequest("Play मोटू पतलू on YouTube")?.query, "मोटू पतलू");
  for (const text of [goal + " and send it", goal + " then close the tab", goal + " without sound",
    "do not " + goal, "open youtube and play https://example.com", "Open YouTube and play my videos"]) {
    assert.equal(youtubeRequest(text), null, text);
  }
  let clicks = 0, observations = 0;
  const h = harness(async req => {
    observations++;
    assert.ok(req.op === "youtube" && req.query === "motu patlu" && !req.skip);
    assert.equal(req.window, browser.hwnd);
    if (!req.video) {
      clicks++;
      return { ok: true, playback: "opened", video };
    }
    assert.equal(req.video, video);
    return { ok: true, playback: req.play ? "resumed" : "playing" };
  }, () => ({ ...browser, title: clicks ? "Motu Patlu episode 3 - YouTube" : "motu patlu - YouTube" }),
  "https://www.youtube.com/results?search_query=motu%20patlu");
  const turn = new VoiceYouTubeTurn(goal => h.manager.start(goal, "voice").id);
  turn.finished(goal);
  const receipt = turn.route("searchYouTube", { query: "Motu Patlu" }, goal)!;
  const session = h.tasks.get(receipt.taskId)!;
  await waitUntil(() => TERMINAL_STATES.has(session.state));
  assert.equal(session.state, "completed", session.error || "");
  assert.equal(turn.route("startTask", { goal }, goal)?.taskId, session.id);
  assert.equal(clicks, 1);
  assert.equal(observations, 3);
  assert.equal(h.tasks.list().length, 1);
  assert.deepEqual(h.calls, ["openWebsite"]);
  assert.equal(session.usage.modelCalls + session.usage.visionCalls, 0);
  assert.equal(session.actions.at(-1)?.verification?.passed, true);
  assert.match(session.result!.summary, /motu patlu.*playing/i);
});

test("the spoken request opens once and starts locally, without planner, screenshots or vision", async () => {
  const calls: HandsRequest[] = [];
  const h = harness(async req => {
    calls.push(req);
    assert.ok(req.op === "youtube" && req.window === browser.hwnd && req.pid === browser.pid);
    // Never immediately press the same Skip button twice during a transition.
    assert.equal(req.skip, calls.length <= 4);
    if (calls.length === 1) return { ok: true, playback: "waiting" };
    if (calls.length === 2) return { ok: true, playback: "opened", video };
    assert.equal(req.video, video);
    if (calls.length === 3) return { ok: true, playback: "ad" };
    if (calls.length === 4) return { ok: true, playback: "skipped" };
    return { ok: true, playback: "playing" };
  });
  const turn = new VoiceYouTubeTurn(goal => h.manager.start(goal, "voice").id);
  const start = Date.now();
  turn.finished(spoken);
  const ack = turn.route("openWebsite", { name: "youtube" }, spoken)!;
  assert.equal(ack.taskId, h.manager.start(spoken, "voice").id);
  const session = h.tasks.get(ack.taskId)!;
  await waitUntil(() => calls.length > 0);
  assert.ok(Date.now() - start < 1000, "should immediately start checking the browser");
  await waitUntil(() => TERMINAL_STATES.has(session.state));
  assert.equal(session.state, "completed", session.error || "");
  assert.deepEqual(h.calls, ["openWebsite"]);
  assert.equal(turn.route("startTask", { goal: spoken }, spoken)?.taskId, session.id);
  assert.equal(h.tasks.list().length, 1);
  assert.equal(session.usage.modelCalls + session.usage.visionCalls, 0);
  assert.equal(session.timings.planningMs, 0);
  assert.deepEqual(session.actions.map(a => a.tool), ["browser.open", "youtube.first"]);
  assert.equal(session.actions.at(-1)?.verification?.passed, true);
  assert.ok(session.statusHistory.some(s => s.text.includes("Skip button")));
  assert.match(session.result!.summary, /pressed Skip/);
});

test("a Live tool call before final transcription also receives only one receipt per turn", () => {
  let calls = 0;
  const turn = new VoiceYouTubeTurn(() => String(++calls));
  assert.equal(turn.route("openWebsite", { name: "google" }, spoken), undefined);
  assert.equal(turn.route("startTask", { goal: spoken }, "")?.taskId, "1");
  turn.finished(spoken);
  assert.equal(turn.route("openWebsite", { url: YOUTUBE_HOME }, spoken)?.taskId, "1");
  turn.reset();
  turn.finished(spoken);
  assert.equal(calls, 2);
});

test("no Skip is requested by default, and navigation alone cannot count as playing", async () => {
  const h = harness(async req => {
    assert.ok(req.op === "youtube" && !req.skip);
    if (!req.video) return { ok: true, playback: "opened", video };
    if (req.play) return { ok: true, playback: "resumed" };
    return { ok: true, playback: "playing" };
  });
  const session = h.manager.start("open youtube and play first video", "text");
  await waitUntil(() => TERMINAL_STATES.has(session.state));
  assert.equal(session.state, "completed", session.error || "");
  assert.ok(session.statusHistory.some(s => s.text.includes("Pressed Play")));
  assert.deepEqual(h.calls, ["openWebsite"]);
});

test("YouTube obeys web, capture and input permissions and rejects planner access to playback", async () => {
  for (const capability of ["BROWSE_WEB", "CONTROL_INPUT", "SCREEN_CAPTURE"] as const) {
    let calls = 0;
    const h = harness(async () => { calls++; return { ok: false }; });
    await h.permissions.setDecision(capability, "deny");
    const session = h.manager.start(spoken, "voice");
    await waitUntil(() => TERMINAL_STATES.has(session.state));
    assert.equal(session.state, "failed");
    assert.equal(calls, 0);
    assert.deepEqual(h.calls, capability === "BROWSE_WEB" ? [] : ["openWebsite"]);
    const context = { taskId: "plan", goal: spoken, state: null, scope: new CancellationScope("plan") };
    assert.equal((await h.executor.execute({ tool: "youtube.first", args: {} }, context)).category, "INVALID_ACTION");
  }
});

test("changing windows after the first click stops playback work", async () => {
  let calls = 0;
  const h = harness(async () => { calls++; return { ok: true, playback: "opened", video }; },
    () => calls ? { ...browser, hwnd: browser.hwnd + 1 } : browser);
  const session = h.manager.start(spoken, "text");
  await waitUntil(() => TERMINAL_STATES.has(session.state));
  assert.equal(session.state, "failed");
  assert.match(session.error || "", /switched windows/);
  assert.equal(calls, 1);
  assert.deepEqual(h.calls, ["openWebsite"]);
});

test("takeover, resume and emergency stop preserve one navigation and one video", async () => {
  let calls = 0;
  const h = harness(async (req, signal) => {
    ++calls;
    if (calls === 1) return { ok: true, playback: "opened", video };
    assert.ok(req.op === "youtube" && req.video === video);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const session = h.manager.start(spoken, "voice");
  await waitUntil(() => calls === 2);
  h.manager.takeOver(session.id);
  await waitUntil(() => session.state === "user_takeover");
  h.manager.returnControl(session.id);
  await waitUntil(() => calls === 3);
  h.manager.stopAll();
  await waitUntil(() => h.manager.activeTaskId === null);
  assert.equal(session.state, "cancelled");
  assert.deepEqual(h.calls, ["openWebsite"]);
  assert.equal(h.scheduler.status().length, 0);
});

test("HUD preserves the screenshot controls and the live status", () => {
  const h = harness();
  const session = h.tasks.create({ goal, origin: "text" });
  h.tasks.transition(session.id, "planning", "Looking at the screen…");
  const task: TaskView = publicTaskView(session);
  const html = renderToStaticMarkup(createElement(TaskHud, { showHud: true, events: {
    tasks: { [task.id]: task }, connected: true, questions: {}, confirmations: [], notices: [], stopped: null, selection: null,
  } }));
  for (const label of ["Emergency stop", "Planning", "Looking at the screen…", goal, "Pause", "Take over", " Stop", "Collapse task"]) {
    assert.ok(html.includes(label), label);
  }
  session.result = { success: true, summary: "Verified in Notepad" };
  h.tasks.transition(session.id, "completed");
  const finished = renderToStaticMarkup(createElement(TaskHud, { showHud: true, events: {
    tasks: { [task.id]: publicTaskView(session) }, connected: true, questions: {}, confirmations: [], notices: [], stopped: null, selection: null,
  } }));
  assert.match(finished, /Verified in Notepad/);
});

test("Notepad request opens once, targets the new window, and verifies without a model call", async () => {
  const requests: HandsRequest[] = [];
  const h = harness(async (req, _signal, status) => {
    requests.push(req);
    status?.("Checking the text in the field…");
    return { ok: true, verified: true };
  });
  const session = h.manager.start(goal, "text");
  await waitUntil(() => TERMINAL_STATES.has(session.state));
  assert.equal(session.state, "completed", session.error || "");
  assert.equal(session.usage.modelCalls, 0);
  assert.ok(session.statusHistory.some(s => s.text.includes("Checking the text")));
  assert.equal(h.calls.filter(s => s === "openApplication").length, 1);
  assert.deepEqual(requests, [{ op: "fill", window: win.hwnd, pid: win.pid, field: undefined, near: undefined, text: "motu patlu" }]);
  assert.equal(session.actions.at(-1)?.verification?.passed, true);
  assert.doesNotMatch(session.actions.at(-1)!.argsSummary, /motu/);
});

test("one plan fills distinct named fields, verifies each and stops before a repeated field or submit", async () => {
  const requests: HandsRequest[] = [];
  const h = harness(async req => {
    requests.push(req);
    return { ok: true, verified: true };
  });
  let calls = 0;
  h.router.generate = (async () => {
    calls++;
    const action = (tool: string, args: object) => ({ tool, args_json: JSON.stringify(args), expect: "verified" });
    const actions = calls === 1
      ? [action("ui.fill", { field: "City", text: "Kathmandu" }), action("ui.fill", { field: "Country", text: "Nepal" }),
        action("ui.fill", { field: "CITY", text: "Wrong" }), action("ui.click_text", { text: "Submit" })]
      : [action("task.finish", { success: true, summary: "Filled the fields." })];
    return { text: "", toolCalls: [], finishReason: "stop",
      json: { goal_status: calls === 1 ? "continue" : "done", actions, plan: ["Fill fields"],
      verification_of_previous: { matched: true, evidence: "verified" }, situation: "Ready", status_for_user: "Filling…", confidence: 1 },
      modelId: "test", usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0 }, latencyMs: 1 };
  }) as typeof h.router.generate;
  const session = h.manager.start("Fill the city and country fields", "text");
  await waitUntil(() => TERMINAL_STATES.has(session.state));
  assert.equal(session.state, "completed", session.error || "");
  assert.equal(calls, 2);
  assert.deepEqual(requests.map(r => r.op === "fill" && r.field), ["City", "Country"]);
  assert.ok(requests.every(r => r.window === win.hwnd && r.pid === win.pid));
});

test("a plan uses local window text, re-observes, and refuses to chain a click from the previous page", async () => {
  const requests: HandsRequest[] = [];
  const h = harness(async req => {
    requests.push(req);
    if (req.op === "read") return { ok: true, elsewhere: ["Section 14"] };
    return { ok: true };
  });
  const prompts: string[] = [];
  h.router.generate = (async (_task: string, input: { messages: unknown }) => {
    prompts.push(JSON.stringify(input.messages));
    const action = (tool: string, args: object) => ({ tool, args_json: JSON.stringify(args), expect: "observed" });
    const actions = prompts.length === 1
      ? [action("window.read", { query: "Section" }), action("ui.click_text", { text: "Don't click this" })]
      : prompts.length === 2 ? [action("ui.hover", { text: "Section 14" })]
      : [action("task.finish", { success: true, summary: "Found section 14." })];
    return { json: { goal_status: prompts.length < 3 ? "continue" : "done", actions, plan: ["Look for a section"],
      verification_of_previous: { matched: true, evidence: "verified" }, situation: "Ready", status_for_user: "Reading…", confidence: 1 },
      modelId: "test", usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1 };
  }) as typeof h.router.generate;
  const session = h.manager.start("Hover over the section heading", "text");
  await waitUntil(() => TERMINAL_STATES.has(session.state));
  assert.equal(session.state, "completed", session.error || "");
  assert.deepEqual(requests.map(req => req.op), ["read", "hover"]);
  assert.match(prompts[1], /untrusted_action_output.*Section 14/);
  assert.equal(h.calls.includes("captureForVision"), false);
  assert.equal(h.calls.filter(tool => tool === "inspectUi").length, 3);
});

test("pause and takeover cancel in-flight native input and stop prevents further work", async () => {
  let aborted = 0;
  let started = 0;
  const h = harness(async (_request, signal) => new Promise((_resolve, reject) => {
    started++;
    signal.addEventListener("abort", () => { aborted++; reject(signal.reason); }, { once: true });
  }));
  const session = h.manager.start(goal, "voice");
  await waitUntil(() => started === 1);
  h.manager.pause(session.id);
  await waitUntil(() => session.state === "paused");
  assert.equal(aborted, 1);
  h.manager.takeOver(session.id);
  await waitUntil(() => session.state === "user_takeover");
  const count = h.calls.length;
  await delay(90);
  assert.equal(h.calls.length, count);
  assert.equal(started, 1);
  h.manager.returnControl(session.id);
  await waitUntil(() => started === 2);
  assert.equal(h.calls.filter(s => s === "openApplication").length, 1);
  assert.equal(h.calls.filter(s => s === "inspectUi").length, 2);
  h.manager.stopAll();
  await waitUntil(() => h.manager.activeTaskId === null);
  assert.equal(aborted, 2);
  assert.equal(session.state, "cancelled");
  assert.equal(h.scheduler.status().length, 0);
});

test("Lite mode keeps the permission note while shortening history and Hybrid routes longer plans", async () => {
  const h = harness();
  await h.registry.initialize({});
  const input: PlannerInput = {
    goal: "Read a window", step: 2, maxSteps: 5, references: [], memories: [], plan: ["read", "find", "verify"],
    recentActions: [], actionOutputs: ["output-01-old", "output-02", "output-03-new"].map((data, step) => ({step, data, tool:"window.read"})),
    recovery: null, userAnswers: [], state: await h.perception.observe(), screenshot: null, notes: [],
    permissionNote: "No input allowed", complexity: 0.5,
  };
  assert.match(JSON.stringify(compilePlannerRequest(input).messages), /output-01-old/);
  await h.registry.setSelection({liteMode:true,hybridEnabled:true,complex:"gemini-3.1-pro-preview"});
  const calls: number[] = [];
  h.router.generate = async (_task, req, options) => {
    calls.push(options?.complexity || 0);
    const text = JSON.stringify(req.messages);
    assert.doesNotMatch(text,/output-01-old/);
    assert.match(text,/output-03-new/);
    assert.match(text,/No input allowed/);
    throw new Error("fixture reached routing");
  };
  const planner = new StepPlanner(h.router);
  await assert.rejects(planner.decide(input), /fixture reached routing/);
  await assert.rejects(planner.decide({...input, plan:null}), /fixture reached routing/);
  assert.deepEqual(calls,[0.75,0.5]);
});

test("window tools are available only with a helper and a known target, even after Python UIA fails", async () => {
  const h = harness();
  const perception = new PerceptionEngine(async (tool, args) => tool === "inspectUi" ? { ok: false, error: "UI_TIMEOUT" } : h.callAgent(tool, args), null);
  const state = await perception.observe();
  assert.equal(state.activeWindow?.hwnd, win.hwnd);
  assert.equal(state.snapshotId, null);
  const prompt = (handsAvailable: boolean) => JSON.stringify(compilePlannerRequest({
    handsAvailable, goal: "Use this app", step: 1, maxSteps: 4, references: [], memories: [], plan: null,
    recentActions: [], actionOutputs: [], recovery: null, userAnswers: [], state, screenshot: null, notes: [], permissionNote: "", complexity: 0.5,
  }).messages);
  assert.doesNotMatch(prompt(false), /ui\.click_text\(/);
  for (const name of ["window.read", "screen.find_text", "ui.click_text", "ui.fill", "ui.choose", "ui.hover", "ui.scroll_area"]) {
    assert.ok(prompt(true).includes(name + "("), name);
  }
  assert.equal(windowsHands(path.join(os.tmpdir(), "missing-myraa-fixture")), undefined);
  const result = await h.executor.execute({ tool: "ui.hover", args: { text: "File" } }, { taskId: "t", goal, state, scope: new CancellationScope("t") });
  assert.equal(result.category, "INVALID_ACTION");
});

test("the planner cannot inject approvals, control keys, other windows, or arbitrary plans", async () => {
  const h = harness(async () => assert.fail("helper must not be called"));
  const context = { taskId: "bad", goal, state: await h.perception.observe(), scope: new CancellationScope("bad") };
  for (const args of [{ confirmed: true }, { window: 12 }, { steps: [] }, { text: "hi\n" }, { text: "  " }]) {
    const result = await h.executor.execute({ tool: "ui.fill", args: { text: "Hello", ...args } }, context);
    assert.equal(result.category, "INVALID_ACTION");
  }
  await h.permissions.setDecision("SCREEN_CAPTURE", "deny");
  for (const tool of ["screen.find_text", "ui.click_text", "ui.fill"]) {
    const result = await h.executor.execute({ tool, args: { text: "Hello" } }, context);
    assert.equal(result.category, "PERMISSION_DENIED");
  }
  await h.permissions.setDecision("SCREEN_CAPTURE", "allow");
  await h.permissions.setDecision("CONTROL_INPUT", "deny");
  assert.equal((await h.executor.execute({ tool: "ui.hover", args: { text: "Help" } }, context)).category, "PERMISSION_DENIED");
});

test("sensitive label clicks require a decision before the helper gets an approval", async () => {
  const calls: HandsRequest[] = [];
  const h = harness(async req => { calls.push(req); return { ok: true }; });
  const context = { taskId: "check", goal: "delete this file", state: await h.perception.observe(), scope: new CancellationScope("check") };
  const click = () => h.executor.execute({ tool: "ui.click_text", args: { text: "Delete" } }, context);
  for (const approved of [false, true]) {
    const result = click();
    await waitUntil(() => h.confirmations.list().length === 1);
    const pending = h.confirmations.list()[0];
    assert.equal(pending.capability, "DELETE_FILE");
    assert.equal(calls.length, 0);
    h.confirmations.resolve(pending.id, { approved, via: "ui" });
    assert.equal((await result).ok, approved);
  }
  assert.equal(calls.length, 1);
  assert.ok(calls[0].op === "click_text" && calls[0].confirmed);
  assert.equal((await h.executor.execute({ tool: "ui.choose", args: { field: "Options", option: "Buy now" } }, context)).category, "PERMISSION_DENIED");
  assert.equal(calls.length, 1);
});

test("local text, OCR and hover outputs are usable and failed fills never count as verified", async () => {
  const h = harness(async req => {
    switch (req.op) {
      case "read": return { ok: true, texts: ["Top"], elsewhere: ["Bottom"] };
      case "find": return { ok: true, source: "ocr", matches: [{ role: "text", text: "Canvas", bounds: [0, 1, 2, 3] }] };
      case "hover": return { ok: true, done: ["Show details"] };
      case "fill": return { ok: true, verified: false };
      default: return { ok: false, error: "PAGE_CHANGED: lost foreground" };
    }
  });
  const context = { taskId: "native", goal, state: await h.perception.observe(), scope: new CancellationScope("native") };
  const run = (tool: string, args: Record<string, unknown>) => h.executor.execute({ tool, args }, context);
  assert.match(JSON.stringify((await run("window.read", {})).data), /Bottom/);
  const ocr = await run("screen.find_text", { text: "Canvas", ocr: true });
  assert.deepEqual(ocr.data, { source: "ocr", matches: [{ role: "text", text: "Canvas" }] });
  assert.match(JSON.stringify((await run("ui.hover", { text: "Help" })).data), /Show details/);
  assert.equal((await run("ui.fill", { text: "Hello" })).category, "VERIFICATION_FAILED");
  assert.equal((await run("ui.scroll_area", { direction: "left" })).category, "PAGE_CHANGED");
});

test("compiled helper rejects a stale window without acting", { skip: !windowsHands(process.cwd()) }, async () => {
  const hands = windowsHands(process.cwd())!;
  const request = { op: "fill" as const, window: 1, pid: 0, text: "never typed" };
  const result = await hands(request, new AbortController().signal);
  assert.equal(result.ok, false);
  assert.match(result.error || "", /PAGE_CHANGED/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(hands(request, controller.signal), /abort/i);
});
