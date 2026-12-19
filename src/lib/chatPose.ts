import type { CharacterSystem } from '../character/core/CharacterSystem';
import type { SavedPose } from '../../shared/character/pose';

const channelName = 'myraa-chat-pose';
type Selection = { characterId: string; pose: SavedPose | null };

/** Publish only poses that the local server has successfully saved. */
export function notifyChatPose(characterId: string, pose: SavedPose | null): void {
  const detail: Selection = { characterId, pose };
  if (typeof BroadcastChannel === 'undefined') {
    window.dispatchEvent(new CustomEvent(channelName, { detail }));
    return;
  }
  const channel = new BroadcastChannel(channelName);
  channel.postMessage(detail);
  channel.close();
}

/** Bind the selection to one model load. Desktop companions own their own seating. */
export async function restoreChatPose(
  system: CharacterSystem, view: 'chat' | 'studio', signal: AbortSignal,
): Promise<void> {
  const characterId = system.characterId;
  let changed = false;
  if (view === 'chat') {
    const apply = (data: Selection) => {
      if (signal.aborted || data?.characterId !== characterId) return;
      changed = true;
      system.restorePose(data.pose, true);
    };
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(channelName);
      channel.onmessage = event => apply(event.data);
      signal.addEventListener('abort', () => channel.close(), { once: true });
    } else {
      window.addEventListener(channelName, event => apply((event as CustomEvent<Selection>).detail), { signal });
    }
  }
  try {
    const response = await fetch(`/api/poses/active?characterId=${encodeURIComponent(characterId)}`, { signal });
    if (!response.ok) throw new Error(`Could not load chat pose (${response.status})`);
    const { pose } = await response.json() as { pose?: SavedPose };
    if (!signal.aborted && !changed && pose && (pose.characterId === characterId || pose.characterId === '*')) {
      system.restorePose(pose, view === 'chat');
    }
  } catch (error) {
    if (!signal.aborted) console.warn('Using the default character pose.', error);
  }
}
