import { StartSensitivity, type RealtimeInputConfig } from "@google/genai";

/** Shared speech timing for chat and the isolated camera conversation.
 * Preserve the first syllable and allow a short pause between words. */
export const liveInputConfig: RealtimeInputConfig = {
  automaticActivityDetection: {
    startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
    prefixPaddingMs: 180,
    silenceDurationMs: 420,
  },
};
