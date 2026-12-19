import React, { useEffect } from "react";
import type { MyraaAudioSession, LiveState } from "../lib/audio";
import type { AppSettings } from "../lib/appApi";
import { MyraaCharacter } from "../character/MyraaCharacter";
import type { CharacterActivity } from "../character/behaviour/behaviours";
import type { PortraitTap } from "../character/core/portraitControls";
import type { MyraaEmotion } from "../character/animation/reactions";

interface MyraaCoreVisualizerProps {
  session: MyraaAudioSession | null;
  state: LiveState;
  appSettings: AppSettings | null;
  controlsEnabled: boolean;
  paused?: boolean;
  onTap?: PortraitTap;
  activeEmotion?: MyraaEmotion;
  characterState: "idle" | "thinking" | "talking";
  /** Reflected material highlights, mapped from the user setting (0..2). */
  reflectionStrength?: number;
  /** Character to show (built-in or imported); undefined = default. */
  characterId?: string;
  onOpenStudio?: () => void;
}

export const MyraaCoreVisualizer: React.FC<MyraaCoreVisualizerProps> = ({
  session,
  state,
  appSettings,
  controlsEnabled,
  paused,
  onTap,
  activeEmotion = "idle",
  characterState,
  reflectionStrength = 1,
  characterId,
  onOpenStudio,
}) => {
  const activity: CharacterActivity =
    state === "speaking" || characterState === "talking" ? "talking" :
    characterState === "thinking" ? "thinking" :
    state === "listening" ? "listening" : "idle";

  // Mirror state to the desktop companion window (same origin).
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel("myraa-character-state");
    const state = { activity, emotion: activeEmotion, characterId };
    channel.postMessage(state);
    channel.onmessage = ({ data }) => {
      if (data?.requestState) {
        channel.postMessage({ ...state, speechQueue: session?.speech.snapshot() ?? [] });
      }
    };
    return () => channel.close();
  }, [activity, activeEmotion, characterId, session]);

  // Send time-stamped mouth cues once per audio buffer. A minimized main
  // window stops rendering frames, but the companion can still play its cues.
  useEffect(() => {
    if (!session || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel("myraa-character-state");
    const stop = session.speech.mirror(speech => channel.postMessage({ speech }));
    return () => {
      stop();
      channel.postMessage({ speech: null });
      channel.close();
    };
  }, [session]);

  return (
    <MyraaCharacter
      poseView="chat"
      desktopOnlyWhenPotato={'myraa' in window}
      appSettings={appSettings}
      controlsEnabled={controlsEnabled}
      paused={paused}
      onTap={onTap}
      showControlHint={false}
      unloadWhenHidden={false}
      onOpenStudio={onOpenStudio}
      characterId={characterId}
      activity={activity}
      emotion={activeEmotion}
      speech={session?.speech}
      outputAnalyser={session?.outputAnalyser ?? null}
      inputAnalyser={session?.inputAnalyser ?? null}
      reflectionStrength={reflectionStrength}
    />
  );
};
