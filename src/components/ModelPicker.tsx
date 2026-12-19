import React, { useState } from "react";
import { ChevronDown, Zap } from "lucide-react";
import { defaultChoice, type ChatGPTChoice } from "../../shared/chatgpt";
import { effortsFor, type Effort, type ModelSlot } from "../../shared/modelSlots";
import type { ModelCatalogue, ModelSelection, ModelView } from "../lib/appApi";

type Slot = ModelSlot | "live";
type Choice = { value: string; name: string; model: ModelView; speed: string; unavailable: boolean };
const optionId = (id: string, speed: string) => speed === "default" ? id : id + "|" + speed;
const groupName = (model: ModelView) => {
  switch (model.provider) {
    case "chatgpt": return "OpenAI";
    case "openai": return "OpenAI · API key";
    case "gemini": return "Gemini";
    default: return model.providerName || model.provider;
  }
};

function choices(catalogue: ModelCatalogue, slot: Slot, selected: string) {
  const groups = new Map<string, Choice[]>();
  const vision = ["reader", "locator", "screen"].includes(slot);
  const second = slot === "backup1" ? "backup2" : slot === "backup2" ? "backup1" : null;
  for (const model of catalogue.models) {
    const caps = model.capabilities;
    if (slot === "live" ? !caps.liveAudio : caps.liveAudio || caps.embedding || (vision && !caps.vision)) continue;
    if (second && model.id === catalogue.selection[second]) continue;
    const unavailable = ["disabled", "not_configured", "unavailable"].includes(model.availability);
    if (unavailable && selected !== model.id) continue;
    const name = groupName(model);
    const options = groups.get(name) || [];
    for (const speed of model.chatgpt?.speeds || [{ id: "default", label: "" }]) {
      const suffix = speed.id === "default" ? "" : " " + speed.label;
      const note = unavailable ? " · Unavailable" : model.provider === "openai" ? " · API" : !caps.vision && slot !== "live" ? " · Text only" : "";
      options.push({ value: optionId(model.id, speed.id), name: model.displayName + suffix + note, model, speed: speed.id, unavailable });
    }
    groups.set(name, options);
  }
  const rank = (name: string) => name === "OpenAI" ? 0 : name === "Gemini" ? 1 : 2;
  return [...groups].sort(([a], [b]) => rank(a) - rank(b));
}

function EffortSlider({ levels, value, update, label, disabled }: {
  levels: ChatGPTChoice[]; value: string; update: (id: string) => void; label: string; disabled: boolean;
}) {
  const [preview, setPreview] = useState<number | null>(null);
  const i = preview ?? Math.max(0, levels.findIndex(e => e.id === value));
  const set = (n: number) => { if (levels[n]) update(levels[n].id); };
  const tick = (e: ChatGPTChoice) => e.id === "xhigh" ? "Extra" : e.id === "none" ? "Off" : e.label;
  if (!levels.length) return null;
  return <div className="mm-effort">
    <div className="mm-line"><span>Effort</span>{levels.length === 1 && <span>{tick(levels[0])}</span>}</div>
    {levels.length > 1 && <>
      <input type="range" aria-label={label + " reasoning effort"} aria-valuetext={levels[i]?.label}
        min={0} max={levels.length - 1} step={1} value={i} disabled={disabled}
        style={{ "--fill": (i * 100 / (levels.length - 1)) + "%" } as React.CSSProperties}
        onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setPreview(i); }}
        onPointerCancel={() => setPreview(null)}
        onPointerUp={e => { setPreview(null); set(Number(e.currentTarget.value)); }}
        onChange={e => { const n = Number(e.target.value); if (preview === null) set(n); else setPreview(n); }} />
      <div className="mm-ticks">
        {levels.map((e, n) => <button key={e.id} type="button" title={e.description} disabled={disabled}
          style={{left: 100 * n / (levels.length - 1) + "%"}} onClick={() => set(n)} aria-pressed={n === i}>{tick(e)}</button>)}
      </div>
    </>}
    <p className="mm-help">{levels[i]?.description || "Higher effort gives the model more time to reason."}</p>
  </div>;
}

export function ModelPicker({ catalogue, slot, label, disabled, select, test, placeholder, hint }: {
  catalogue: ModelCatalogue; slot: Slot; label: string; disabled: boolean; select: (patch: Partial<ModelSelection>) => void;
  test?: (slot: ModelSlot, id: string) => void; placeholder?: string; hint?: string;
}) {
  const selection = catalogue.selection;
  const id = selection[slot] || "";
  const model = catalogue.models.find(m => m.id === id);
  const controls = model?.chatgpt;
  const plan = slot !== "live" && controls ? selection.chatgpt?.[slot] || defaultChoice(id, controls) : undefined;
  const groups = choices(catalogue, slot, id);
  const options = groups.flatMap(([, items]) => items);
  const selected = optionId(id, plan?.speed || "default");
  const current = options.find(o => o.value === selected);
  const change = (value: string) => {
    const choice = options.find(o => o.value === value);
    const patch: Partial<ModelSelection> = { [slot]: choice?.model.id ?? value };
    if (slot !== "live" && choice?.model.chatgpt) {
      const pref = choice.model.id === id && plan ? plan : defaultChoice(choice.model.id, choice.model.chatgpt);
      patch.chatgpt = { [slot]: { ...pref, speed: choice.speed } };
    }
    select(patch);
  };
  const efforts = controls?.efforts || effortsFor(model).map(e => ({
    id: e, label: e === "off" ? "Min" : e[0].toUpperCase() + e.slice(1), description: "",
  }));
  const auto = slot === "brain" || slot === "background";
  const value = slot === "live" ? "" : plan?.effort || selection.efforts?.[slot] || model?.defaultEffort || "low";
  return <div className="mm-picker">
    <div className="mm-line">
      <label htmlFor={"model-" + slot}>{label}</label>
      {test && slot !== "live" && current && !current.unavailable && <button type="button" disabled={disabled}
        aria-label={"Test " + label} onClick={() => test(slot, id)}><Zap size={12}/>Test</button>}
    </div>
    {hint && <p className="mm-help">{hint}</p>}
    <div className="mm-select">
      <select id={"model-" + slot} value={selected} disabled={disabled} onChange={e => change(e.target.value)}>
        {slot !== "live" && <option value={auto ? "auto" : ""}>{placeholder || "Auto"}</option>}
        {groups.map(([name, items]) => <optgroup label={name} key={name}>
          {items.map(o => <option key={o.value} value={o.value} disabled={o.unavailable}>{o.name}</option>)}
        </optgroup>)}
      </select>
      <ChevronDown aria-hidden="true" size={16}/>
    </div>
    {slot !== "live" && !!current && !current.unavailable && <EffortSlider label={label}
      disabled={disabled} levels={efforts} value={value} update={effort => select(plan
        ? { chatgpt: { [slot]: { ...plan, effort } } }
        : { efforts: { [slot]: effort as Effort } })} />}
    {plan && <p className="mm-help mm-plan">{plan.speed !== "default"
      ? "Faster speeds can use more of your ChatGPT plan or credits." : "Uses your ChatGPT plan or credits."}</p>}
    {model?.provider === "openai" && <p className="mm-help">Billed separately to your OpenAI API account.</p>}
  </div>;
}
