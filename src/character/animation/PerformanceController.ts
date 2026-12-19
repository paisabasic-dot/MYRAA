import * as THREE from 'three';
import type { BoneMap } from '../config/types';
import type { CharacterActivity } from '../behaviour/behaviours';
import type { PoseBuffer } from './PoseBuffer';
import { applyHandPose } from './HandPose';
import { REACTIONS, type Reaction } from './reactions';
import { applyAiriIdle, applyAiriReaction } from './airi/playback';

const ACTIVITIES: CharacterActivity[] = ['idle', 'listening', 'thinking', 'talking'];

export interface PerformanceUpdateContext {
  delta: number;
  speechOpenness: number;
  activity: CharacterActivity;
  emotion: string;
  pose: PoseBuffer;
  bones: BoneMap;
}

/**
 * Persistent character acting for app states and emotions.
 *
 * Random behaviours create spontaneity, but an explicit app state must read
 * immediately and continuously. This layer supplies that body language while
 * remaining additive with idle, gaze and one-shot behaviours.
 */
export class PerformanceController {
  private time = 0;
  private speechAccent = 0;
  private thinkingTime = 0;
  private handDrive = 0;
  private thinkingHand = 0;
  private gestureTime = 0;
  private gestureStrength = 0;
  private readonly activityWeights: Record<CharacterActivity, number> = {
    idle: 1,
    listening: 0,
    thinking: 0,
    talking: 0,
  };
  private readonly emotionWeights = Object.fromEntries(
    REACTIONS.map((emotion) => [emotion, 0])
  ) as Record<Reaction, number>;
  private readonly elapsed = { ...this.emotionWeights };
  private previousCue = 'idle';

  update({ delta, speechOpenness, activity, emotion, pose, bones }: PerformanceUpdateContext): void {
    this.time += delta;
    // Follow stressed syllables more slowly than the jaw, easing back at pauses.
    this.speechAccent += (speechOpenness - this.speechAccent) * (1 - Math.exp(-9 * delta));
    const activityBlend = 1 - Math.exp(-5.2 * delta);
    const emotionBlend = 1 - Math.exp(-4.6 * delta);

    for (const name of ACTIVITIES) {
      this.activityWeights[name] = THREE.MathUtils.lerp(
        this.activityWeights[name],
        name === activity ? 1 : 0,
        activityBlend
      );
    }
    const cue = emotion === 'idle' && activity === 'thinking' ? 'thinking' : emotion;
    let gestureWeight = 0;
    for (const name of REACTIONS) {
      // A stream of transcription chunks is one cue, even over many frames.
      if (name === cue && cue !== this.previousCue) this.elapsed[name] = 0;
      else this.elapsed[name] += delta;
      this.emotionWeights[name] = THREE.MathUtils.lerp(
        this.emotionWeights[name],
        name === cue ? 1 : 0,
        emotionBlend
      );
      gestureWeight += this.emotionWeights[name];
    }

    this.previousCue = cue;
    applyAiriIdle(this.time, 0.35 + 0.36 * this.activityWeights.idle, pose, bones);

    // Natural hands are never ruler-straight, even at rest.
    applyHandPose(pose, bones, 'left', 'relaxed', 0.7);
    applyHandPose(pose, bones, 'right', 'relaxed', 0.7);

    this.applyListening(this.activityWeights.listening, pose, bones);

    // A transcription can enter and leave "thinking" within a few frames.
    // Let the face react immediately. The much longer reach to the chin
    // needs time to accelerate, including when interrupted halfway through.
    this.thinkingTime = cue === 'thinking' ? this.thinkingTime + delta : 0;
    const reach = this.thinkingTime > (emotion === 'thinking' ? 0.08 : 0.38);
    const armBlend = 1 - Math.exp(-5.7 * delta);
    this.handDrive += ((reach ? 1 : 0) - this.handDrive) * armBlend;
    this.thinkingHand += (this.handDrive - this.thinkingHand) * armBlend;
    this.applyThinking(this.emotionWeights.thinking, this.thinkingHand, pose, bones);

    // Use the phrase envelope for hands. Syllable-level movement belongs
    // to the mouth and head and makes a long sleeve visibly shake.
    const talking = this.activityWeights.talking;
    const strength = talking * (1 - 0.75 * gestureWeight) * (1 - this.thinkingHand);
    this.gestureStrength += (strength - this.gestureStrength) * (1 - Math.exp(-6 * delta));
    if (this.gestureStrength < 0.005 && activity !== 'talking') this.gestureTime = 0;
    else this.gestureTime += delta;
    this.applyTalking(talking, pose, bones);

    for (const name of REACTIONS) {
      const weight = this.emotionWeights[name];
      if (weight <= 0.001) continue;
      applyAiriReaction(name, this.elapsed[name], weight, pose, bones);
      this.applyEmotion(name, weight * 0.65, pose, bones);
    }
  }

  private applyListening(weight: number, pose: PoseBuffer, bones: BoneMap): void {
    if (weight <= 0.001) return;
    const attentive = 0.82 + Math.sin(this.time * 1.25) * 0.04;
    pose.addEuler(bones.upperBody2, -0.025 * attentive, 0, 0, weight);
    pose.addEuler(bones.head, -0.015, Math.sin(this.time * 0.55) * 0.018, 0.035, weight);
    pose.addEuler(bones.neck, 0, 0, 0.012, weight);
    pose.addEuler(bones.shoulderL, 0, 0, 0.018, weight);
    pose.addEuler(bones.shoulderR, 0, 0, -0.018, weight);
  }

  private applyThinking(weight: number, hand: number, pose: PoseBuffer, bones: BoneMap): void {
    if (weight <= 0.001 && hand <= 0.001) return;
    const settle = 0.94 + Math.sin(this.time * 0.7) * 0.025;
    pose.addEuler(bones.head, -0.045, 0.11, -0.065, weight);
    pose.addEuler(bones.neck, -0.015, 0.035, -0.018, weight);
    pose.addEuler(bones.upperBody2, 0.018, 0.035, 0, weight);

    // Bring the upper arm forward before folding the elbow so the hand
    // reaches the chin from outside the torso, including on the way down.
    pose.addEuler(bones.shoulderR, 0, 0, -0.055, hand);
    pose.addEuler(bones.armR, -0.49, 0.71, 0.15 * settle, 1 - (1 - hand) ** 2);
    pose.addEuler(bones.elbowR, -0.30, 0.12, 2.48, hand);
    pose.addEuler(bones.wristR, 0.04, 0.2, 0.45, hand);
    applyHandPose(pose, bones, 'right', 'point', hand * 0.95);
  }

  private applyTalking(weight: number, pose: PoseBuffer, bones: BoneMap): void {
    if (weight <= 0.001 && this.gestureStrength < 0.005) return;
    const cycle = this.gestureTime / 2.5;
    const phase = cycle - Math.floor(cycle);
    const gesture = Math.pow(Math.sin(phase * Math.PI), 2);
    const leftLeads = Math.floor(cycle) % 2 === 0;
    const emphasis = gesture * this.gestureStrength * 0.78;

    pose.addEuler(bones.head, this.speechAccent * 0.034, Math.sin(this.time * 0.8) * 0.012, 0, weight);
    pose.addEuler(bones.upperBody2, -0.012, Math.sin(this.time * 0.65) * 0.018, 0, weight);

    if (leftLeads) {
      pose.addEuler(bones.armL, 0, -0.16, 0.28, emphasis);
      pose.addEuler(bones.elbowL, 0.04, -0.3, 0.11, emphasis);
      pose.addEuler(bones.wristL, -0.08, 0.13, Math.sin(phase * Math.PI * 2) * 0.06, emphasis);
      applyHandPose(pose, bones, 'left', 'delicate', emphasis);
    } else {
      pose.addEuler(bones.armR, 0, 0.16, -0.28, emphasis);
      pose.addEuler(bones.elbowR, 0.04, 0.3, -0.11, emphasis);
      pose.addEuler(bones.wristR, -0.08, -0.13, -Math.sin(phase * Math.PI * 2) * 0.06, emphasis);
      applyHandPose(pose, bones, 'right', 'delicate', emphasis);
    }
  }

  private applyEmotion(
    emotion: Reaction,
    weight: number,
    pose: PoseBuffer,
    bones: BoneMap
  ): void {
    const slow = Math.sin(this.time * 1.35);
    const side = Math.sin(this.time * 0.62);
    const bounce = Math.sin(this.time * 3.1);
    const soften = 0.5 + 0.5 * Math.sin(this.time * 0.9);

    switch (emotion) {
      case 'happy':
        pose.addEuler(bones.head, -0.015 + bounce * 0.004, side * 0.028, side * 0.035, weight);
        pose.addEuler(bones.neck, 0, side * 0.01, side * 0.012, weight);
        pose.addEuler(bones.upperBody2, -0.02, -side * 0.015, -side * 0.008, weight);
        pose.addEuler(bones.shoulderL, 0, 0, 0.016 + bounce * 0.006, weight);
        pose.addEuler(bones.shoulderR, 0, 0, -0.016 - bounce * 0.006, weight);
        break;

      case 'excited':
        pose.addTranslation(bones.center, 0, bounce * 0.03 + 0.025, 0, weight);
        pose.addEuler(bones.head, -0.018 + bounce * 0.012, side * 0.045, side * 0.02, weight);
        pose.addEuler(bones.upperBody2, -0.025 + bounce * 0.008, side * 0.03, 0, weight);
        pose.addEuler(bones.shoulderL, 0, 0, 0.055 + bounce * 0.014, weight);
        pose.addEuler(bones.shoulderR, 0, 0, -0.055 - bounce * 0.014, weight);
        pose.addEuler(bones.armL, 0, -0.05, 0.12 + bounce * 0.025, weight);
        pose.addEuler(bones.armR, 0, 0.05, -0.12 - bounce * 0.025, weight);
        applyHandPose(pose, bones, 'left', 'open', weight);
        applyHandPose(pose, bones, 'right', 'open', weight);
        break;

      case 'curious':
        pose.addEuler(bones.head, -0.03 + slow * 0.006, -side * 0.055, side * 0.13, weight);
        pose.addEuler(bones.neck, -0.006, -side * 0.018, side * 0.045, weight);
        pose.addEuler(bones.upperBody2, -0.025, side * 0.025, -side * 0.012, weight);
        break;

      case 'thinking':
        pose.addEuler(bones.head, -0.02, side * 0.055, -side * 0.04, weight);
        pose.addEuler(bones.neck, -0.008, side * 0.018, -side * 0.012, weight);
        break;

      case 'proud':
        pose.addEuler(bones.head, -0.06 + slow * 0.004, side * 0.018, -side * 0.015, weight);
        pose.addEuler(bones.neck, -0.018, side * 0.008, 0, weight);
        pose.addEuler(bones.upperBody2, -0.035, -side * 0.012, 0, weight);
        pose.addEuler(bones.shoulderL, 0, 0, 0.035, weight);
        pose.addEuler(bones.shoulderR, 0, 0, -0.035, weight);
        break;

      case 'angry':
        pose.addEuler(bones.head, 0.055, -0.045, -0.035, weight);
        pose.addEuler(bones.upperBody2, 0.06, 0.035, 0, weight);
        pose.addEuler(bones.shoulderL, 0, 0, 0.045, weight);
        pose.addEuler(bones.shoulderR, 0, 0, -0.045, weight);
        applyHandPose(pose, bones, 'left', 'softFist', weight);
        applyHandPose(pose, bones, 'right', 'softFist', weight);
        break;

      case 'sad':
        pose.addEuler(bones.head, 0.085 + slow * 0.008, side * 0.02, side * 0.025, weight);
        pose.addEuler(bones.neck, 0.025, side * 0.008, side * 0.01, weight);
        pose.addEuler(bones.upperBody2, 0.05, -side * 0.012, 0, weight);
        pose.addEuler(bones.shoulderL, 0, 0, -0.045, weight);
        pose.addEuler(bones.shoulderR, 0, 0, 0.045, weight);
        applyHandPose(pose, bones, 'left', 'softFist', weight * 0.35);
        applyHandPose(pose, bones, 'right', 'softFist', weight * 0.35);
        break;

      case 'confused': {
        const tilt = Math.sin(this.time * 0.75);
        const leftShrug = 0.025 + (0.5 + 0.5 * tilt) * 0.035;
        const rightShrug = 0.025 + (0.5 - 0.5 * tilt) * 0.035;
        pose.addEuler(bones.head, 0.015, -tilt * 0.07, -tilt * 0.12, weight);
        pose.addEuler(bones.neck, 0, -tilt * 0.02, -tilt * 0.035, weight);
        pose.addEuler(bones.shoulderL, 0, 0, leftShrug, weight);
        pose.addEuler(bones.shoulderR, 0, 0, -rightShrug, weight);
        break;
      }

      case 'surprised':
        pose.addEuler(bones.head, 0.035 + bounce * 0.005, side * 0.018, 0, weight);
        pose.addEuler(bones.upperBody2, 0.045, -side * 0.015, 0, weight);
        pose.addEuler(bones.shoulderL, 0, 0, 0.065 + soften * 0.01, weight);
        pose.addEuler(bones.shoulderR, 0, 0, -0.065 - soften * 0.01, weight);
        pose.addEuler(bones.armL, 0, -0.04, 0.09, weight);
        pose.addEuler(bones.armR, 0, 0.04, -0.09, weight);
        applyHandPose(pose, bones, 'left', 'open', weight);
        applyHandPose(pose, bones, 'right', 'open', weight);
        break;

      case 'embarrassed': {
        const shySide = Math.sin(this.time * 0.48);
        pose.addTranslation(bones.center, shySide * 0.02, 0, 0, weight);
        pose.addEuler(bones.head, 0.075 + soften * 0.008, shySide * 0.095, -shySide * 0.055, weight);
        pose.addEuler(bones.neck, 0.024, shySide * 0.028, -shySide * 0.018, weight);
        pose.addEuler(bones.upperBody2, 0.032, -shySide * 0.025, 0, weight);
        pose.addEuler(bones.shoulderL, 0, 0, -0.052, weight);
        pose.addEuler(bones.shoulderR, 0, 0, 0.052, weight);
        pose.addEuler(bones.armL, 0.015, -0.1, -0.08, weight);
        pose.addEuler(bones.armR, 0.015, 0.1, 0.08, weight);
        pose.addEuler(bones.elbowL, 0, -0.12, -0.06, weight);
        pose.addEuler(bones.elbowR, 0, 0.12, 0.06, weight);
        applyHandPose(pose, bones, 'left', 'delicate', weight * 0.8);
        applyHandPose(pose, bones, 'right', 'delicate', weight * 0.8);
        break;
      }

      case 'playful': {
        const tease = Math.sin(this.time * 0.9);
        pose.addEuler(bones.head, -0.025, -0.04 + tease * 0.035, 0.08 + tease * 0.04, weight);
        pose.addEuler(bones.neck, -0.006, -0.015 + tease * 0.012, 0.022 + tease * 0.01, weight);
        pose.addEuler(bones.upperBody2, -0.018, -tease * 0.028, tease * 0.018, weight);
        pose.addEuler(bones.armL, 0, -0.09, 0.1 + tease * 0.025, weight);
        pose.addEuler(bones.wristL, 0, 0.1, 0.1 + tease * 0.04, weight);
        applyHandPose(pose, bones, 'left', 'delicate', weight * 0.8);
        break;
      }
    }
  }

}
