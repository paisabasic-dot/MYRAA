import React, { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Loader2 } from "lucide-react";
import type { ChatGPTAction } from "../../shared/chatgpt";
import { api, type ModelCatalogue } from "../lib/appApi";

type Props = {
  catalogue: ModelCatalogue;
  disabled: boolean;
  act: (action: ChatGPTAction, accountKey?: string) => void;
  reload: () => Promise<void>;
};

export function AccountSettings({ catalogue, disabled, act, reload }: Props) {
  const account = catalogue.chatgpt;
  const [confirm, setConfirm] = useState(false);
  const [savedKey, setSavedKey] = useState<string>();
  const [editing, setEditing] = useState("");
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const welcome = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (account?.welcome) welcome.current?.showModal();
    else welcome.current?.close();
  }, [account?.welcome]);

  const accounts = account?.accounts ?? [];
  const selectedKey = savedKey === "new" || accounts.some(a => savedKey === a.key) ? savedKey : accounts[0]?.key;
  const providers = catalogue.providers;
  const rows = [
    { id: "openai", name: "OpenAI" }, { id: "gemini", name: "Gemini" },
    ...providers.filter(p => p.enabled && p.locality !== "local" && !["openai", "gemini", "chatgpt"].includes(p.id))
      .map(p => ({ id: p.id, name: p.displayName })),
  ];
  const locked = disabled || saving || account?.waiting;
  const edit = (id: string) => { setEditing(id); setKey(""); setError(""); setNotice(""); };
  const save = async (id: string) => {
    if (saving || !key.trim()) return;
    setSaving(true);
    setError("");
    try {
      if (id === "gemini") await api.saveGeminiKey(key.trim());
      else await api.saveProviderKey(id, key.trim());
      edit("");
      setNotice(id === "gemini" ? "Gemini key saved. Reconnect voice to use it." : "Key saved. Choose a model under Default.");
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the key.");
    } finally { setSaving(false); }
  };
  return <>
    <p className="mm-help">Sign in with ChatGPT or add an API key.</p>
    {rows.map(({ id, name }) => {
      const p = providers.find(item => item.id === id);
      const openai = id === "openai";
      const signedIn = openai && account?.connected;
      const connected = signedIn || p?.configured;
      const accountLabel = accounts.length > 1 ? accounts[0].label : account?.email;
      const count = catalogue.models.filter(m => m.chatgpt).length;
      return <section className="mm-account" aria-label={name} key={id}>
        <div className="mm-line">
          <strong>{name}{connected && <span className="mm-led" role="img" aria-label="Connected" />}</strong>
          <div className="mm-links">
            {openai && account && (account.waiting
              ? <button type="button" disabled={disabled} onClick={() => act("cancel")}>Cancel sign-in</button>
              : signedIn
                ? <button type="button" disabled={locked} onClick={() => setConfirm(!confirm)}>{confirm ? "Cancel" : "Sign out"}</button>
                : <button type="button" className="mm-login" disabled={locked}
                    onClick={() => { act("login", selectedKey); setSavedKey(undefined); }}>Continue with ChatGPT</button>)}
            {p?.enabled && <button type="button" disabled={locked} onClick={() => edit(editing === id ? "" : id)}>
              {editing === id ? "Cancel" : p.configured ? "Replace key" : "Add key"}
            </button>}
          </div>
        </div>
        {openai && account?.waiting && <div className="mm-confirm">
          <p role="status" className="mm-help"><Loader2 className="animate-spin" size={13}/> {account.completing
            ? "Finishing sign-in with ChatGPT…" : "Finish sign-in in your browser"}</p>
          {!account.completing && <div className="mm-links">
            <button type="button" disabled={disabled} onClick={() => act("reopen")}>Open browser again <ArrowUpRight size={13}/></button>
            <span className="mm-help">Alt + Tab switches windows.</span>
          </div>}
        </div>}
        {signedIn && !account?.waiting && <div className="mm-line mm-help">
          <span className="mm-ellipsis" title={accountLabel}>{accountLabel || "ChatGPT plan"} · {count} {count === 1 ? "model" : "models"}</span>
          <button type="button" onClick={() => act("usage")} disabled={locked}>Manage usage <ArrowUpRight size={12}/></button>
        </div>}
        {signedIn && confirm && <div className="mm-confirm">
          <p>Signing out restores default models for jobs using ChatGPT. Your memories stay on this PC.</p>
          <div className="mm-links">
            <button type="button" disabled={locked} onClick={() => { setConfirm(false); act("logout"); }}>Confirm sign out</button>
            <button type="button" disabled={locked} onClick={() => { setConfirm(false); act("forget"); }}>Sign out and forget</button>
          </div>
        </div>}
        {openai && !account?.connected && !account?.waiting && accounts.length > 0 && <div className="mm-line">
          <select aria-label="Saved ChatGPT account" value={selectedKey} disabled={locked} onChange={e => setSavedKey(e.target.value)}>
            {accounts.map(a => <option key={a.key} value={a.key}>{a.label}</option>)}
            <option value="new">Add another account</option>
          </select>
          {selectedKey !== "new" && <button type="button" disabled={locked} onClick={() => act("forget", selectedKey)}>Forget account</button>}
        </div>}
        {openai && !signedIn && !account?.waiting && <p className="mm-help">Use your ChatGPT plan or credits for computer control and memory. OpenAI API keys use separate billing.</p>}
        {id === "gemini" && <p className="mm-help">Gemini Live handles voice. You can also choose Gemini for computer control and memory.</p>}
        {p?.configured && <p className="mm-key-status">API key saved</p>}
        {p?.verificationError && <p role="alert" className="mm-error">Could not check {name} models. Check the key and refresh.</p>}
        {editing === id && <form onSubmit={e => { e.preventDefault(); void save(id); }}>
          <div className="mm-line">
            <input type="password" value={key} aria-label={name + " API key"} placeholder={"Paste your " + name + " API key"} autoFocus
              autoComplete="off" spellCheck={false} disabled={locked} onChange={e => { setKey(e.target.value); setError(""); }} />
            <button type="submit" className="mm-primary" disabled={locked || !key.trim()}>{saving ? "Saving…" : "Save key"}</button>
          </div>
          {error && <p role="alert" className="mm-error">{error}</p>}
        </form>}
      </section>;
    })}
    {notice && <p role="status" className="mm-good">{notice}</p>}
    <p className="mm-help">Windows protects saved keys and sign-in tokens for this user.</p>
    <dialog ref={welcome} aria-labelledby="plan-welcome" onCancel={e => { e.preventDefault(); act("dismiss"); }}>
      <h3 id="plan-welcome">Your ChatGPT plan is connected</h3>
      <p>Choose a model in Default to use your plan or credits. Computer tasks can send screen text and images. Memory tasks can send conversation excerpts and saved facts.</p>
      <div className="mm-line">
        <button type="button" disabled={disabled} onClick={() => act("usage")}>Manage usage <ArrowUpRight size={12}/></button>
        <button type="button" className="mm-primary" disabled={disabled} onClick={() => act("dismiss")}>Got it</button>
      </div>
    </dialog>
  </>;
}
