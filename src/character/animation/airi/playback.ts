import type { BoneMap } from '../../config/types';
import type { PoseBuffer } from '../PoseBuffer';
import type { Reaction } from '../reactions';
import clips from './clips.json';

interface Clip {
  duration: number;
  tracks: Partial<Record<keyof BoneMap, number[]>>;
}

function apply(clip: Clip, phase: number, weight: number, pose: PoseBuffer, bones: BoneMap): void {
  for (const joint in clip.tracks) {
    const slot = joint as keyof BoneMap;
    const data = clip.tracks[slot]!;
    const frame = phase * (data.length / 3 - 1);
    const index = Math.floor(frame);
    const a = index * 3;
    const b = Math.min(a + 3, data.length - 3);
    const t = frame - index;
    pose.addEuler(
      bones[slot] || (slot === 'upperBody2' ? bones.upperBody : undefined),
      data[a] + (data[b] - data[a]) * t,
      data[a + 1] + (data[b + 1] - data[a + 1]) * t,
      data[a + 2] + (data[b + 2] - data[a + 2]) * t,
      weight / 1000,
    );
  }
}

export function applyAiriIdle(time: number, weight: number, pose: PoseBuffer, bones: BoneMap): void {
  apply(clips.idle, (time % clips.idle.duration) / clips.idle.duration, weight, pose, bones);
}

// The controller crossfades the entrance and any interrupted gesture. Ease out
// the tail even when the expression stays active longer than the source clip.
export function applyAiriReaction(name: Reaction, time: number, weight: number, pose: PoseBuffer, bones: BoneMap): void {
  const clip = clips[name];
  if (time >= clip.duration || weight <= 0.001) return;
  const fade = Math.min(1, (clip.duration - time) / 0.45);
  apply(clip, time / clip.duration, weight * fade * fade * (3 - 2 * fade), pose, bones);
}
