import type { LiveServerMessage } from "@google/genai";

/** A single model update may contain text and multiple consecutive PCM parts. */
export function* liveAudioParts(content: LiveServerMessage["serverContent"]): Generator<string> {
  if (content?.interrupted) return;
  for (const part of content?.modelTurn?.parts ?? []) {
    const inline = part.inlineData;
    if (!part.thought && inline?.data && (!inline.mimeType || inline.mimeType.startsWith("audio/"))) {
      yield inline.data;
    }
  }
}
