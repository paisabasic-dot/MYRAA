import React, { useEffect, useState } from "react";
import { ChevronRight, Loader2, RefreshCw } from "lucide-react";
import type { ChatGPTAction } from "../../shared/chatgpt";
import type { ModelSlot } from "../../shared/modelSlots";
import { api, type ModelCatalogue, type ModelSelection } from "../lib/appApi";
import { AccountSettings } from "./ChatGPTSettings";
import { ModelPicker } from "./ModelPicker";

const tabs = ["Default", "Hybrid", "Subagents", "Backups", "Accounts"] as const;
type Tab = typeof tabs[number];

function Switch({ title, hint, checked, disabled, change }: {
  title: string; hint: string; checked: boolean; disabled: boolean; change: (checked: boolean) => void;
}) {
  return <div className="mm-line mm-switch">
    <div><strong>{title}</strong><p className="mm-help">{hint}</p></div>
    <button type="button" role="switch" aria-label={title} aria-checked={checked} disabled={disabled} onClick={() => change(!checked)}><span/></button>
  </div>;
}

export function ModelSelectorPanel({ catalogue, onChanged }: { catalogue: ModelCatalogue; onChanged: (catalogue: ModelCatalogue) => void }) {
  const [tab, setTab] = useState<Tab>(() => catalogue.chatgpt?.waiting || catalogue.chatgpt?.welcome ||
    !catalogue.providers.some(p => p.enabled && p.configured) ? "Accounts" : "Default");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const s = catalogue.selection;
  const account = catalogue.chatgpt;
  const waiting = !!account?.waiting;
  const disabled = busy || waiting;
  const planError = account?.error || catalogue.providers.find(p => p.id === "chatgpt")?.verificationError;
  const name = (slot: ModelSlot | "live") => {
    const model = catalogue.models.find(m => m.id === s[slot]);
    const pref = slot !== "live" ? s.chatgpt?.[slot] : undefined;
    const speed = pref && pref.speed !== "default" ? model?.chatgpt?.speeds.find(sp => sp.id === pref.speed)?.label : "";
    return [model?.displayName || "Auto", speed].filter(Boolean).join(" ");
  };
  const go = (next: Tab) => { setTab(next); setMessage(null); };
  useEffect(() => {
    if (!waiting || busy) return;
    let active = true;
    const poll = setInterval(() => {
      void api.models().then(fresh => {
        if (active && (!fresh.chatgpt?.waiting || fresh.chatgpt.completing !== account?.completing)) {
          onChanged(fresh);
          setMessage(null);
        }
      }).catch(() => {});
    }, 900);
    return () => { active = false; clearInterval(poll); };
  }, [waiting, account?.completing, busy, onChanged]);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try { await fn(); }
    catch (error) { setMessage({ ok: false, text: error instanceof Error ? error.message : "Could not update model settings." }); }
    finally { setBusy(false); }
  };
  const act = (action: ChatGPTAction, key?: string) => run(async () => {
    const updated = await api.chatgpt(action, key);
    onChanged({ ...catalogue, ...updated });
    if (action === "dismiss" && updated.models.some(m => m.chatgpt)) go("Default");
  });
  const select = (patch: Partial<ModelSelection>) => run(async () => {
    onChanged({ ...catalogue, selection: await api.selectModels(patch) });
  });
  const test = (slot: ModelSlot, id: string) => run(async () => {
    const result = await api.testModel(id, slot);
    const ok = result.ok !== false && !result.error;
    if (!ok) return setMessage({ ok: false, text: result.error || "Test failed." });
    const model = catalogue.models.find(m => m.id === id);
    const requested = model?.chatgpt?.speeds.find(sp => sp.id === s.chatgpt?.[slot]?.speed)?.label;
    const served = result.serviceTier && ({ default: "Standard", priority: "Fast", ultrafast: "Ultrafast" })[result.serviceTier];
    const latency = typeof result.latencyMs === "number" ? " in " + result.latencyMs + " ms" : "";
    const tier = served ? (requested && served !== requested
      ? " You requested " + requested + ". OpenAI reported " + served + " for this test."
      : " OpenAI reported " + served + " speed.") : "";
    setMessage({ ok: true, text: (model?.displayName || name(slot)) + " responded" + latency + "." + tier });
  });
  const reload = () => run(async () => {
    const updated = await api.refreshModels();
    onChanged({ ...catalogue, ...updated });
    const issues = updated.providers.filter(p => p.enabled && p.configured && p.verificationError).map(p => p.displayName);
    setMessage(issues.length ? { ok: false, text: "Could not refresh " + issues.join(", ") + ". Check Accounts." } : { ok: true, text: "Model list updated." });
  });
  const picker = (slot: ModelSlot | "live", label: string, placeholder?: string, hint?: string) =>
    <ModelPicker {...{ catalogue, slot, label, placeholder, hint, select, test, disabled }} />;
  const copy = () => select({ background: s.brain, ...(s.chatgpt?.brain ? {chatgpt:{background:s.chatgpt.brain}} : {}),
    ...(s.efforts?.brain ? { efforts: { background: s.efforts.brain } } : {}) });
  return <section className="mm-panel" aria-label="Models and accounts">
    <div className="mm-tabs" role="tablist" aria-label="Model settings">
      {tabs.map(t => <button type="button" id={"mm-" + t} key={t} role="tab" aria-selected={tab === t}
        aria-controls="mm-page" onClick={() => go(t)} disabled={disabled && tab !== t}>{t}</button>)}
    </div>
    <div role="tabpanel" id="mm-page" className="mm-page" aria-labelledby={"mm-" + tab}>
      {message && <p role="status" className={message.ok ? "mm-good" : "mm-error"}>{message.text}</p>}
      {planError && <p role="alert" className="mm-error">{planError}</p>}
      {tab === "Default" && <>
        {picker("brain", "Chat model", "Auto · Choose for each task")}
        <Switch title="Lite mode" hint="Use less screen detail and shorter action history for computer control." checked={!!s.liteMode}
          disabled={disabled} change={liteMode => select({liteMode})} />
        <div className="mm-roles">
          <details>
            <summary><ChevronRight size={15}/><strong>Memory</strong><span className="mm-ellipsis">{name("background")}</span></summary>
            {picker("background", "Memory model", "Auto · Choose for each summary", "Summarizes conversations and updates saved facts.")}
            {s.brain !== "auto" && <button type="button" onClick={copy} disabled={disabled}>Use chat model settings for memory</button>}
          </details>
          <details>
            <summary><ChevronRight size={15}/><strong>Voice</strong><span className="mm-ellipsis">{name("live")}</span></summary>
            {picker("live", "Gemini Live model", undefined, "Changes apply when you reconnect voice.")}
          </details>
        </div>
        {!account?.connected && <button type="button" disabled={disabled} onClick={() => go("Accounts")}>Connect ChatGPT or add a key <ChevronRight size={14}/></button>}
      </>}
      {tab === "Hybrid" && <>
        <p className="mm-help">Choose a different model for specific computer tasks.</p>
        <Switch title="Use hybrid models" hint="Other tasks keep using your chat model." checked={!!s.hybridEnabled} disabled={disabled}
          change={hybridEnabled => select({ hybridEnabled })} />
        {s.hybridEnabled && <>
          {picker("complex", "Complex planning", "Chat model", "For plans with at least three steps or a failed step to recover from.")}
          {picker("screen", "Screen analysis", "Chat model", "For screenshots, reading windows and locating controls.")}
        </>}
      </>}
      {tab === "Subagents" && <>
        <p className="mm-help">Give MYRAA’s screen tools their own models. They report what they see to the computer planner.</p>
        <Switch title="Use subagents" hint="These settings take priority over Hybrid for each tool." checked={!!s.specialistsEnabled} disabled={disabled}
          change={specialistsEnabled => select({ specialistsEnabled })} />
        {s.specialistsEnabled && <>
          {picker("reader", "Screen reader", "Follow computer settings", "Reads text and describes the current window.")}
          {picker("locator", "Target finder", "Follow computer settings", "Finds the position of a button, field or menu.")}
        </>}
      </>}
      {tab === "Backups" && <>
        <Switch title="Use backup models" hint="Try another model on a limit or temporary failure. Backups can receive task details, screens and memory context."
          checked={s.fallbackAllowed} disabled={disabled} change={fallbackAllowed => select({ fallbackAllowed })} />
        {s.fallbackAllowed && <>
          {picker("backup1", "First backup", "None")}
          {picker("backup2", "Second backup", "None")}
          <p className="mm-help">{s.backup1 || s.backup2
            ? "Backup order · " + [s.backup1 && name("backup1"), s.backup2 && name("backup2")].filter(Boolean).join(" → ")
            : "Leave both empty for automatic fallback on computer tasks. OpenAI models require an explicit selection."}</p>
        </>}
        <Switch title="Offline fallback" hint="Use an available local model when the internet is offline." checked={s.offlineLocalFallback}
          disabled={disabled} change={offlineLocalFallback => select({offlineLocalFallback})} />
      </>}
      {tab === "Accounts" && <AccountSettings catalogue={catalogue} disabled={busy} act={act} reload={reload}/>}
    </div>
    <div className="mm-line mm-footer">
      <span>{s.brain.startsWith("chatgpt:") ? "ChatGPT plan" : account?.connected ? "ChatGPT connected" : "Voice · Gemini Live"}</span>
      <button type="button" onClick={reload} disabled={disabled}>{busy ? <Loader2 className="animate-spin" size={13}/> : <RefreshCw size={13}/>} Refresh models</button>
    </div>
  </section>;
}
