import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { ModelRegistry } from "../models/registry";
import { ModelRouter } from "../models/router";
import { ChatGPTAccount, type AccountIO } from "../models/chatgpt/account";
import { completedResponse, planCatalogue } from "../models/chatgpt/provider";
import { ModelError } from "../models/types";
import { SecretStore } from "../secrets/secretStore";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelSelectorPanel } from "../src/components/ModelSelector";
import { openAccountPage } from "../electron/accountBrowser.cjs";

const keys = generateKeyPair("RS256");
const slug = "fixture-planner";
const model = "chatgpt:" + slug;
const listed = { slug, display_name: "Example model", visibility: "list", default_reasoning_level: "medium",
  supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
  service_tiers: [{ id: "priority", name: "Fast" }, { id: "ultrafast", name: "Ultrafast" }],
  additional_speed_tiers: ["fast"],
  input_modalities: ["text", "image"], base_instructions: "private catalog text" };
const catalog = { models: [{ ...listed, slug: "not-listed", visibility: "hide" }, listed,
  { slug: "fixture-light", display_name: "Light", visibility: "list", input_modalities: ["text"] }] };
const event = (type: string, payload: any) => "event: " + type + "\r\ndata: " + JSON.stringify({type, ...payload}) + "\r\n\r\n";
const result = (text: string, tier?: string) => event("response.output_text.delta", { delta: text }) +
  event("response.completed", { response: { status: "completed", service_tier: tier, usage: { input_tokens: 11, output_tokens: 2 } } });
const json = (obj: any, status = 200) => Response.json(obj, { status });
const publicIssuer = "https://auth.openai.com";
const fixtures = async (mode = "") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-account-"));
  const { privateKey, publicKey } = await keys;
  let auth!: URL;
  let issued = "oaiapp_fixture";
  let exchanges = 0, renewals = 0, revokes = 0;
  const calls: any[] = [];
  const saved = new Map<string, string>();
  const io: AccountIO = {
    read: k => saved.get(k), write: (k, v) => { saved.set(k, v); },
    open: address => { auth = new URL(address); return true; },
    fetch: async (url, init) => {
      const form = init?.body as URLSearchParams;
      if (url === publicIssuer + "/.well-known/jwks.json") return json({ keys: [{ ...await exportJWK(publicKey), kid: "example" }] });
      if (url === publicIssuer + "/api/accounts/oauth/revoke") {
        revokes++;
        assert.equal(form.get("client_id"), issued);
        assert.ok(form.get("token")?.startsWith("private-refresh"));
        return new Response(null, {status: 200});
      }
      if (url === publicIssuer + "/api/accounts/oauth/token") {
        const renew = form.get("grant_type") === "refresh_token";
        assert.equal(form.get("client_id"), issued);
        assert.equal(form.get("resource"), "https://api.openai.com/v1");
        if (renew) {
          renewals++;
          assert.equal(form.get("refresh_token"), "private-refresh0");
          await sleep(25);
        } else {
          exchanges++;
          assert.equal(form.get("code"), "one-time-code");
          assert.equal(form.get("redirect_uri"), auth.searchParams.get("redirect_uri"));
          assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), auth.searchParams.get("code_challenge"));
        }
        const id = await new SignJWT({ nonce: mode === "nonce" ? "bad" : auth.searchParams.get("nonce"), email: "demo@example.org" })
          .setProtectedHeader({ alg: "RS256", kid: "example" }).setSubject("fixture-user").setIssuer(publicIssuer)
          .setExpirationTime("5m").setAudience(mode === "aud" ? "other-app" : issued).sign(privateKey);
        return json({ access_token: "private-access" + renewals, refresh_token: "private-refresh" + renewals,
          id_token: id, expires_in: mode === "refresh" && !renew ? 10 : 3600, token_type: "Bearer",
          scope: mode === "scope" ? "openid profile" : auth.searchParams.get("scope") });
      }
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer private-access" + renewals);
      if (url === "https://api.openai.com/v1/models") return json(catalog);
      assert.equal(url, "https://api.openai.com/v1/responses");
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (body.service_tier === "fast" || mode === "unsupported-tier") {
        return json({ detail: "Unsupported service_tier: fast" }, 400);
      }
      if (mode === "tier-report") return new Response(result("ok",body.service_tier === "priority" ? "default" : body.service_tier));
      return new Response(result('{"ok":true}'));
    },
  };
  const registry = new ModelRegistry(dir, () => undefined, io);
  await registry.initialize({});
  const account = registry.account!;
  const send = async (override: Record<string,string> = {}) => {
    if (mode === "multiple") issued = override.client_id || "oaiapp_fixture";
    const u = new URL(auth.searchParams.get("redirect_uri")!);
    assert.equal(u.hostname, "127.0.0.1");
    assert.equal(u.pathname, "/auth/callback");
    u.search = new URLSearchParams({ state: auth.searchParams.get("state")!, code: "one-time-code", client_id: "oaiapp_fixture", ...override }).toString();
    const callback = await fetch(u);
    await callback.text();
    for (let i = 0; i < 90 && account.status().waiting && !override.state; i++) await sleep(10);
    return callback.status;
  };
  return { io, dir, registry, account, send, calls, url: () => auth, counts: () => ({ exchanges, renewals, revokes }) };
};

test("ChatGPT registration verifies PKCE and a signed ID token, and binds the callback to this attempt", async t => {
  const f = await fixtures();
  t.after(() => f.account.shutdown());
  await f.account.login();
  const auth = f.url();
  assert.equal(auth.origin, publicIssuer);
  assert.equal(auth.pathname, "/api/accounts/authorize");
  assert.equal(auth.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(auth.searchParams.get("agent_name_hint"), "MYRAA");
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.equal(await f.send({ state: "incorrect" }), 400);
  assert.equal(f.counts().exchanges, 0);
  assert.equal(await f.send(), 200);
  const view = f.registry.publicCatalogue();
  assert.equal(view.chatgpt?.connected, true);
  assert.equal(view.chatgpt?.welcome, true);
  assert.equal(view.chatgpt?.email, "demo@example.org");
  assert.doesNotMatch(JSON.stringify(view), /private-|one-time-code|oaiapp_fixture|fixture-user|private catalog text/);
  assert.deepEqual(view.models.filter(m => m.chatgpt).map(m => m.displayName), ["Example model", "Light"]);
  f.account.dismiss();
  await f.account.logout();
  assert.equal(f.counts().revokes, 1);
  assert.equal(f.account.status().connected, false);
  assert.equal(f.registry.getModel(model), undefined);
  await f.account.login();
  assert.equal(f.url().searchParams.get("client_id"), "oaiapp_fixture");
  assert.equal(f.url().searchParams.has("agent_name_hint"), false);
  assert.equal(f.url().searchParams.get("ext_agent_host_id"), auth.searchParams.get("ext_agent_host_id"));
  assert.notEqual(f.url().searchParams.get("state"), auth.searchParams.get("state"));
  assert.equal(await f.send({ client_id: "wrong" }), 400);
  assert.equal(f.counts().exchanges, 1);
  await f.account.login();
  assert.equal(await f.send(), 200);
  assert.equal(f.account.status().welcome, false);
  await f.account.logout(true);
  assert.equal(f.account.status().canReconnect, false);
});

test("reopening keeps the same OAuth attempt, hides its URL and can recover from a failed launch", async t => {
  const f = await fixtures();
  t.after(() => f.account.shutdown());
  const urls: string[] = [];
  const original = f.io.open;
  f.io.open = async url => {
    urls.push(url);
    if (urls.length === 1) throw new Error("not available: " + url);
    await sleep(10);
    return original(url);
  };
  await f.account.login();
  assert.equal(f.account.status().waiting, true);
  assert.match(f.account.status().error!, /Open browser again/);
  const markup = renderToStaticMarkup(createElement(ModelSelectorPanel, {catalogue:f.registry.publicCatalogue(),onChanged:()=>{}}));
  assert.match(markup,/Open browser again/);
  assert.doesNotMatch(markup + JSON.stringify(f.registry.publicCatalogue()), /auth\.openai\.com|code_challenge|redirect_uri|urn:uuid/);
  await Promise.all([f.account.reopen(),f.account.reopen()]);
  assert.equal(urls.length,2);
  assert.equal(urls[0],urls[1]);
  assert.equal(f.account.status().error,undefined);
  assert.equal(await f.send(),200);
  await f.account.reopen();
  assert.equal(urls.length,2);
  assert.equal(f.counts().exchanges,1);
});

test("desktop opens a new default browser window, targets only the new browser and respects a user focus change", async t => {
  const f = await fixtures();
  t.after(() => f.account.shutdown());
  await f.account.login();
  const url = f.url().href;
  const path = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const urls: string[] = [], external: string[] = [], focused: number[] = [];
  let active = true, minimize = 0, first = true, didFocus = true;
  const env = {
    app:{getApplicationInfoForProtocol:async()=>({path})},
    shell:{openExternal:async (address:string)=>external.push(address)},
    owner:{isFocused:()=>active, isDestroyed:()=>false, minimize:()=>minimize++},
    win32:{
      available:()=>true,
      listWindows:()=>first ? [{hwnd:1}] : [{hwnd:1},{hwnd:2},{hwnd:3}],
      isBrowserWindow:(w:{hwnd:number},exe:string)=>w.hwnd!==2 && exe===path,
      bringForward:(w:{hwnd:number})=>{focused.push(w.hwnd);return didFocus;},
    },
    wait:async <T = void>(_ms?: number, value?: T) => value as T,
    launchWindow:async(exe:string,address:string)=>{assert.equal(exe,path);urls.push(address);first=false;},
  };
  assert.equal(await openAccountPage(url,env),true);
  assert.deepEqual(focused,[3]);
  assert.equal(minimize,0);
  assert.deepEqual(urls,[url]);
  assert.deepEqual(external,[]);
  first = true;
  await openAccountPage(url,{ ...env,wait:async <T = void>(_ms?: number, value?: T)=>{active=false;return value as T;} });
  assert.deepEqual(focused,[3]);
  assert.equal(minimize,0);
  active = true;
  first = true;
  didFocus = false;
  await openAccountPage(url,env);
  assert.equal(minimize,1);
  assert.equal(await openAccountPage(url,{...env,launchWindow:async()=>{throw new Error("launch failed");}}),true);
  assert.deepEqual(external,[url]);
  assert.equal(await openAccountPage(url.replace("auth.openai.com","auth.openai.com.invalid"),env),false);
  assert.equal(await openAccountPage(url.replace("127.0.0.1","host.invalid"),env),false);
  assert.equal(await openAccountPage("file:///nothing",env),false);
  assert.equal(await openAccountPage("https://chatgpt.com/settings/usage",env),true);
  assert.deepEqual(external,[url,"https://chatgpt.com/settings/usage"]);
});

test("saved registrations with matching emails reconnect separately and cannot inherit another account's model choice", async t => {
  const f = await fixtures("multiple");
  const defaultBrain = f.registry.getSelection().brain;
  t.after(() => f.account.shutdown());
  await f.account.login();
  assert.equal(await f.send(), 200);
  const first = f.account.status().accounts[0];
  await f.registry.setSelection({ brain: model });
  await f.account.logout();
  await f.account.login("new");
  assert.equal(f.url().searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(await f.send({client_id:"oaiapp_second"}), 200);
  const [second, saved] = f.account.status().accounts;
  assert.deepEqual(saved, first);
  assert.notEqual(first.label, second.label);
  assert.equal(f.registry.getSelection().brain, defaultBrain);
  await f.account.logout();
  await f.account.login(first.key);
  assert.equal(f.url().searchParams.get("client_id"), "oaiapp_fixture");
  assert.equal(await f.send(), 200);
  assert.deepEqual(f.account.status().accounts, [first, second]);
  await f.account.logout();
  await f.account.logout(true, second.key);
  assert.deepEqual(f.account.status().accounts, [first]);
  await assert.rejects(f.account.login(second.key), /Choose a saved account/);
});

test("decline, cancellation, incorrect identity and missing subscription scope never authorize inference", async () => {
  for (const mode of ["nonce", "aud", "scope", "decline", "cancel"]) {
    const f = await fixtures(mode);
    await f.account.login();
    if (mode === "cancel") f.account.cancel();
    else assert.equal(await f.send(mode === "decline" ? { error: "access_denied" } : {}), 400);
    assert.equal(f.account.status().connected, false);
    assert.equal(f.account.status().waiting, false);
    await assert.rejects(f.account.request("models", new AbortController().signal), /Reconnect ChatGPT/);
    if (mode === "decline" || mode === "cancel") assert.equal(f.counts().exchanges, 0);
  }
});

test("the refresh grant rotates once across concurrent requests", async () => {
  const f = await fixtures("refresh");
  f.account.onChange = () => {};
  await f.account.login();
  assert.equal(await f.send(), 200);
  await Promise.all(Array.from({ length: 4 }, () => f.account.request("models", new AbortController().signal)));
  assert.equal(f.counts().renewals, 1);
  await f.account.logout();
});

test("computer and memory keep distinct efforts and speeds across restarts, with Gemini voice unchanged", async () => {
  const f = await fixtures();
  const initial = f.registry.getSelection();
  await f.account.login();
  assert.equal(await f.send(), 200);
  assert.deepEqual(f.registry.getSelection(), initial);
  const router = new ModelRouter(f.registry);
  assert.throws(() => router.candidates("planning"), /No configured model|not available/);
  await f.registry.setSelection({brain: model, background: model});
  const prefs = { brain: { model, effort: "high", speed: "fast" }, background: { model, effort: "low", speed: "default" } };
  await f.registry.setSelection({chatgpt:prefs});
  await assert.rejects(f.registry.setSelection({live:model}), /realtime voice/);
  await assert.rejects(f.registry.setSelection({chatgpt:{brain:{ model, effort: "invented", speed: "fast" }}}), /unavailable/);
  await assert.rejects(f.registry.setSelection({chatgpt:{brain:{ model, effort: "low", speed: "unlisted" }}}), /unavailable/);
  const registry = new ModelRegistry(f.dir, () => undefined, f.io);
  await registry.initialize({});
  assert.equal(registry.getSelection().live, initial.live);
  assert.deepEqual(registry.getSelection().chatgpt,prefs);
  const live = new ModelRouter(registry);
  const req = { purpose: "memory.consolidation", messages: [{role: "user" as const, parts: [{type: "text" as const, text: "remember"}]}],
    temperature: .1, maxOutputTokens: 500, responseSchema: { type: "object", required: ["ok"], properties: {ok:{type:"boolean"}}} };
  const reply = await live.generate("summarization",req,{role:"background"});
  assert.deepEqual(reply.json, {ok:true});
  assert.equal(reply.usage.inputTokens,11);
  await live.generate("planning", { ...req, purpose: "planner.step", messages:[{role:"user",parts:[{type:"image",mimeType:"image/jpeg",data:"ZmFrZQ=="}]}] });
  const [memory, computer] = f.calls;
  assert.equal(memory.reasoning.effort,"low");
  assert.equal(memory.service_tier,undefined);
  assert.equal(computer.reasoning.effort,"high");
  assert.equal(computer.service_tier,"priority");
  assert.equal(computer.model,slug);
  assert.match(computer.input[0].content[0].image_url,/^data:image\/jpeg/);
  assert.equal(computer.stream,true);
  assert.equal(computer.store,false);
  assert.equal(computer.temperature,undefined);
  assert.equal(computer.max_output_tokens,undefined);
  const html = renderToStaticMarkup(createElement(ModelSelectorPanel,{catalogue:registry.publicCatalogue(),onChanged:()=>{}}));
  for (const name of ["Default","Hybrid","Subagents","Backups","Accounts","Manage usage","Sign out"]) assert.ok(html.includes(name),name);
  registry.account!.dismiss();
  const panel = renderToStaticMarkup(createElement(ModelSelectorPanel,{catalogue:registry.publicCatalogue(),onChanged:()=>{}}));
  for (const name of ["Chat model","Memory","Voice","Lite mode","reasoning effort","Example model Ultrafast","Example model Fast"]) assert.ok(panel.includes(name),name);
  assert.doesNotMatch(html,/private-access|not-listed|private-refresh/);
  await registry.account!.logout();
  assert.equal(registry.getSelection().live,initial.live);
  assert.equal(registry.getSelection().brain,initial.brain);
  assert.equal(registry.getSelection().background,"auto");
});

test("ChatGPT is opt-in for each hybrid or backup slot, and sign-out resets every occupied slot", async () => {
  const f = await fixtures();
  await f.account.login();
  assert.equal(await f.send(),200);
  const router = new ModelRouter(f.registry);
  await f.registry.setSelection({backup1:model, screen:model, reader:model, hybridEnabled:true, fallbackAllowed:false,
    chatgpt:{screen:{model,effort:"low",speed:"fast"},backup1:{model,effort:"high",speed:"default"}}});
  assert.throws(() => router.candidates("planning"),/not available/);
  await router.generate("planning",{messages:[],purpose:"planner.step"},{vision:true});
  assert.equal(f.calls[0].service_tier,"priority");
  await f.registry.setSelection({fallbackAllowed:true});
  await router.generate("planning",{messages:[],purpose:"planner.step"});
  assert.equal(f.calls[1].reasoning.effort,"high");
  assert.equal(f.calls[1].service_tier,undefined);
  await f.account.logout();
  assert.doesNotMatch(JSON.stringify(f.registry.getSelection()), /chatgpt:/);
});

test("Test sends priority for a saved Fast selection, reports the actual tier and leaves other speed settings intact", async () => {
  const f = await fixtures("tier-report");
  await f.account.login();
  assert.equal(await f.send(), 200);
  const router = new ModelRouter(f.registry);
  await f.registry.setSelection({ brain: model, background: model, fallbackAllowed: false,
    chatgpt: { brain: { model, speed: "fast", effort: "low" }, background: { model, speed: "default", effort: "low" } } });
  const first = await router.test(model, undefined, "brain");
  assert.equal(first.ok, true);
  assert.equal(first.serviceTier, "default");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].service_tier, "priority");
  assert.equal(f.calls[0].reasoning.effort, "low");
  assert.equal(f.registry.getSelection().chatgpt?.brain?.speed, "fast");
  assert.equal((await router.test(model, undefined, "background")).ok, true);
  assert.equal("service_tier" in f.calls[1], false);
  await f.registry.setSelection({ chatgpt: { brain: { model, speed: "ultrafast", effort: "low" } } });
  assert.equal((await router.test(model, undefined, "brain")).serviceTier, "ultrafast");
  assert.equal(f.calls[2].service_tier, "ultrafast");
  assert.equal(f.calls.length, 3);
});

test("speed errors identify the setting safely without silent retries or raw provider text", async () => {
  const f = await fixtures("unsupported-tier");
  await f.account.login();
  assert.equal(await f.send(), 200);
  await f.registry.setSelection({ brain: model, chatgpt: { brain: { model, speed: "fast", effort: "low" } } });
  const result = await new ModelRouter(f.registry).test(model, undefined, "brain");
  assert.equal(result.ok, false);
  assert.equal(f.calls.length, 1);
  assert.match(result.error!, /rejected this speed/);
  assert.doesNotMatch(result.error!, /service_tier/);
  const stream = event("error", { param: "reasoning.effort", message: "sensitive example text" });
  await assert.rejects(completedResponse(new Response(stream), new AbortController().signal),
    (error: Error) => /reasoning effort/.test(error.message) && !/sensitive/.test(error.message));
});

test("ChatGPT streams require completion and reject a late quota error, incomplete or partial data", async () => {
  const signal = new AbortController().signal;
  const partial = event("response.output_text.delta",{delta:'{"ok":true}'});
  await assert.rejects(completedResponse(new Response(partial),signal), /disconnected/);
  await assert.rejects(completedResponse(new Response(partial + event("response.incomplete",{})),signal), /finishing/);
  await assert.rejects(completedResponse(new Response(partial + event("response.failed",{response:{error:{code:"subscription_sharing_usage_limit_exceeded"}}})),signal),
    (e:any)=>e instanceof ModelError && e.code === "RATE_LIMIT" && !e.retryable);
  const bytes = new TextEncoder().encode(result("नमस्ते"));
  const s = new ReadableStream<Uint8Array>({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close();}});
  assert.equal((await completedResponse(new Response(s),signal)).text,"नमस्ते");
});

test("only listed ChatGPT models are selectable, with each model's own speed tiers", () => {
  const rows = planCatalogue({models:[...catalog.models,{slug:"older",visibility:"list",additional_speed_tiers:["priority"],supported_reasoning_levels:["medium"]}]});
  assert.equal(rows[1].capabilities.vision,false);
  assert.deepEqual(rows[1].chatgpt?.speeds.map(s=>s.id),["default"]);
  assert.deepEqual(rows[2].chatgpt?.speeds.map(s=>s.id),["default","fast"]);
  assert.throws(()=>planCatalogue({data:[]}),/plan model list/);
});

test("Windows protects the subscription record and round-trips it across restarts", { skip: process.platform !== "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"myraa-protection-"));
  const store = new SecretStore(dir);
  const account = new ChatGPTAccount({read:k=>store.get(k),write:(k,v)=>store.set(k,v),open:()=>true});
  await account.login();
  account.cancel();
  assert.doesNotMatch(fs.readFileSync(path.join(dir,"secrets.v2.json"),"utf8"),/urn:uuid/);
  assert.match(new SecretStore(dir).get("oauth:chatgpt:v1")!,/urn:uuid/);
});
