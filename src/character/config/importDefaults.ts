import type { CharacterConfig } from './types';

// The importer normalizes the standing height to 20 world units.
export const importDefaults: Pick<CharacterConfig,
  'camera' | 'lighting' | 'materialTuning' | 'render' | 'physics' | 'idle' | 'behaviour' | 'lipSync'
> = {
  camera: {
    targetBone: '', targetOffset: 0, distance: 23, fov: 32,
    heightOffset: 0, parallax: 0.04, minDistance: 5, maxDistance: 55,
  },
  lighting: {
    keyAzimuth: -35, keyElevation: 40, keyIntensity: 1.1, keyColor: 0xfff3e8,
    fillAzimuth: 40, fillElevation: 15, fillIntensity: 0.45, fillColor: 0xddeaff,
    rimAzimuth: 150, rimElevation: 35, rimIntensity: 0.8, rimColor: 0xe6ecff,
    hairLightIntensity: 0.4, hairLightColor: 0xffffff,
    frontFillIntensity: 0.3, frontFillColor: 0xffffff,
    face: {
      keyAzimuth: -25, keyElevation: 30, keyIntensity: 0.9, keyColor: 0xfff5ec,
      fillIntensity: 0.5, fillColor: 0xffffff, topIntensity: 0.2, topColor: 0xfff7ef,
      rimIntensity: 0.3, rimColor: 0xe6ecff, bounceIntensity: 0.15, bounceColor: 0xffddcc,
    },
    ambientIntensity: 0.5, ambientSkyColor: 0xf0f5ff, ambientGroundColor: 0xffe5d6,
    environmentIntensity: 0.3,
    shadow: { enabled: true, mapSize: 2048, radius: 3, bias: -0.0002, normalBias: 0.02, opacity: 0.35 },
  },
  materialTuning: {},
  render: {
    exposure: 1, toneMapping: 'neutral', antialias: true, maxPixelRatio: 2, targetFps: 60,
    bloom: { enabled: false, strength: 0.15, radius: 0.4, threshold: 1 },
  },
  physics: {
    frequency: 60, maxSubSteps: 4, gravity: 9.8, globalAmplitude: 1,
    groups: {}, fallback: { match: [] },
  },
  idle: {
    breathRate: 0.24, breathDepth: 1, swayRate: 0.12, swayAmount: 1,
    postureIntervalMin: 6, postureIntervalMax: 14, blinkIntervalMin: 2.5, blinkIntervalMax: 6,
    doubleBlinkChance: 0.12, saccadeIntervalMin: 0.5, saccadeIntervalMax: 2,
  },
  behaviour: { intervalMin: 8, intervalMax: 18, noRepeatWindow: 3, busyIntervalScale: 2 },
  lipSync: { attack: 0.6, release: 0.5, gain: 0.96, noiseFloor: 0.003, maxWeight: 0.85, visemeBlendRate: 0.36 },
};
