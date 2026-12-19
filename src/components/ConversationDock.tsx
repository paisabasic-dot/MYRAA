import { useEffect, useRef, useState, type FC } from "react";
import { ArrowUp, CircleAlert, LoaderCircle, MessageCircleMore, Power, X } from "lucide-react";
import type { LiveState } from "../lib/audio";

interface DockProps {
  state: LiveState;
  userCaption: string;
  modelCaption: string;
  error: string | null;
  onDismiss: () => void;
  onSend: (message: string) => void;
  onToggle: () => void;
}

// A caption stays dismissed as more words stream in from the same speaker.
// The parent changes the key when the next speaker takes a turn.
const Caption: FC<{ speaker: string; text: string }> = ({ speaker, text }) => {
  const [hidden, setHidden] = useState(false);
  const caption = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (caption.current) caption.current.scrollTop = caption.current.scrollHeight;
  }, [text]);

  if (hidden) return null;
  return (
    <div id="cinematic-subtitles" className="conversation-caption">
      <span>{speaker}</span>
      <button type="button" className="caption-close" aria-label="Hide caption" title="Hide caption" onClick={() => setHidden(true)}>
        <X size={15} strokeWidth={1.9} aria-hidden />
      </button>
      <p ref={caption} aria-live="polite">{text}</p>
    </div>
  );
};

export function ConversationDock({ state, userCaption, modelCaption, error, onDismiss, onSend, onToggle }: DockProps) {
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const canSend = !!draft.trim() && state !== "connecting";
  const powerLabel = state === "disconnected" ? "Turn on" : state === "connecting" ? "Cancel" : "Turn off";
  const text = modelCaption || userCaption;
  const speaker = modelCaption ? "MYRAA" : "You";

  return (
    <footer className="conversation-dock">
      {error ? (
        <div className="conversation-error" role="alert">
          <CircleAlert aria-hidden size={18} />
          <p>{error}</p>
          <button type="button" onClick={onDismiss} aria-label="Dismiss error"><X size={16} /></button>
        </div>
      ) : text && (
        <Caption key={speaker} speaker={speaker} text={text} />
      )}

      <div className="conversation-row">
        <form
          className="message-bar"
          onSubmit={event => {
            event.preventDefault();
            if (!canSend) return;
            onSend(draft.trim());
            setDraft("");
            input.current?.focus();
          }}
        >
          <MessageCircleMore className="message-symbol" aria-hidden size={22} strokeWidth={1.7} />
          <textarea
            ref={input}
            rows={1}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            aria-label="Message MYRAA"
            placeholder="Message MYRAA…"
            enterKeyHint="send"
          />
          <button type="submit" aria-label="Send message" disabled={!canSend}>
            <ArrowUp size={22} strokeWidth={2.2} aria-hidden />
          </button>
        </form>

        <button
          type="button"
          className="voice-power"
          aria-label={state === "connecting" ? "Cancel connection" : powerLabel + " MYRAA"}
          aria-pressed={state !== "disconnected"}
          onClick={onToggle}
          title={state === "disconnected" ? "Turn on voice" : state === "connecting" ? "Cancel connection" : "End session"}
        >
          <span className="power-surface">
            {state === "connecting" ? (
              <LoaderCircle aria-hidden size={22} className="animate-spin" />
            ) : (
              <Power aria-hidden size={22} strokeWidth={2.1} />
            )}
            <span className="power-label">{powerLabel}</span>
          </span>
        </button>
      </div>
    </footer>
  );
}
