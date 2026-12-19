/**
 * Offline conversion for a local AIRI checkout. Run from the MYRAA root:
 * node scripts/import-airi-motion.mjs "<path to airi-main>"
 * Only sampled joint angles are needed at runtime. No model, artwork, audio,
 * VRM loader or Live2D SDK is loaded by the renderer.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Euler, Quaternion } from 'three';
import { unzipSync } from 'three/addons/libs/fflate.module.js';

const root = process.argv[2];
if (!root) throw new Error('Pass the folder containing the AIRI checkout.');
const source = (path) => readFileSync(join(root, path));
const target = 'src/character/animation/airi';
const radians = Math.PI / 180;

// Quantise small local rotations to milliradians, interpolated during playback.
function sample(seconds, rate, at) {
  const tracks = {};
  const count = Math.round(seconds * rate);
  for (let frame = 0; frame <= count; frame++) {
    for (const [joint, xyz] of Object.entries(at(seconds * frame / count))) {
      if (xyz.some(v => !Number.isFinite(v))) throw new Error('Invalid motion for ' + joint);
      (tracks[joint] ??= []).push(...xyz.map(v => Math.round(v * 1000)));
    }
  }
  return { duration: seconds, tracks };
}

function idleMotion() {
  const bytes = source('packages/stage-ui-three/src/assets/vrm/animations/idle_loop.vrma');
  const size = bytes.readUInt32LE(12);
  const gltf = JSON.parse(bytes.toString('utf8', 20, 20 + size));
  const data = index => {
    const a = gltf.accessors[index];
    const view = gltf.bufferViews[a.bufferView];
    if (a.componentType !== 5126 || view.byteStride) throw new Error('Expected packed FLOAT tracks');
    const offset = bytes.byteOffset + 28 + size + (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
    return new Float32Array(bytes.buffer, offset, a.count * (a.type === 'VEC4' ? 4 : 1));
  };
  const animation = gltf.animations[0];
  const channels = {};
  for (const { target, sampler } of animation.channels) {
    if (target.path !== 'rotation') continue;
    const { input, output } = animation.samplers[sampler];
    const times = data(input);
    const values = data(output);
    channels[gltf.nodes[target.node].name] = { times, values };
  }

  // Collapse the source's extra spine and neck bones, keeping MYRAA's own
  // relaxed stance, root position, feet and seat anchors.
  const joints = {
    upperBody: ['root', 'torso_1', 'torso_2', 'torso_3'],
    upperBody2: ['torso_4', 'torso_5', 'torso_6'],
    neck: ['neck_1', 'neck_2'], head: ['head'],
    shoulderL: ['l_shoulder'], shoulderR: ['r_shoulder'],
    armL: ['l_up_arm'], armR: ['r_up_arm'],
    elbowL: ['l_low_arm'], elbowR: ['r_low_arm'],
    wristL: ['l_hand'], wristR: ['r_hand'],
  };
  function rotation(names, seconds) {
    const q = new Quaternion();
    for (const name of names) {
      const { times, values } = channels[name];
      let i = 0;
      while (i + 2 < times.length && times[i + 1] < seconds) i++;
      const t = (seconds - times[i]) / (times[i + 1] - times[i]);
      q.multiply(new Quaternion().fromArray(values, i * 4)
        .slerp(new Quaternion().fromArray(values, (i + 1) * 4), Math.min(t, 1)));
    }
    return q.normalize();
  }
  const rest = Object.values(joints).map(names => rotation(names, 0).invert());
  const length = channels.head.times.at(-1);
  return sample(length, 12, time => Object.fromEntries(
    Object.entries(joints).map(([key, names], index) => {
      const delta = rest[index].clone().multiply(rotation(names, time));
      const { x, y, z } = new Euler().setFromQuaternion(delta);
      return [key, [x, y, z]];
    }),
  ));
}

// Cubism motion3 segments store times as well as values. Solve the time axis
// of each cubic before sampling its angle, including nonuniform control points.
const cubic = (a, b, c, d, t) => a*(1-t)**3 + 3*b*t*(1-t)**2 + 3*c*t*t*(1-t) + d*t**3;
function evaluate(s, time) {
  let [x, y] = s;
  for (let i = 2; i < s.length;) {
    const type = s[i++];
    const end = type === 1 ? i + 4 : i;
    const until = s[end], value = s[end + 1];
    if (time < until) {
      if (type === 0) return y + (value - y) * (time - x) / (until - x);
      if (type === 2) return y;
      if (type === 3) return value;
      if (type !== 1) throw new Error('Unsupported curve type ' + type);
      let lo = 0, hi = 1;
      for (let step = 0; step < 16; step++) {
        const mid = (lo + hi) / 2;
        if (cubic(x, s[i], s[i + 2], until, mid) < time) lo = mid;
        else hi = mid;
      }
      return cubic(y, s[i + 1], s[i + 3], value, (lo + hi) / 2);
    }
    x = until;
    y = value;
    i = end + 2;
  }
  return y;
}

const files = unzipSync(source('packages/stage-ui/src/assets/live2d/models/hiyori_pro_zh.zip'), {
  filter: file => file.name.endsWith('.motion3.json'),
});
// The sample has tap, flick and idle clips. These are MYRAA's choices of
// gesture and time window for each emotion, not named 3D actions in AIRI.
const windows = {
  happy:       [1, 0, 2.8],
  excited:     [6, 0, 3],
  playful:     [3, 0, 2.9],
  proud:       [8, 0, 2.1],
  curious:     [5, 0, 2.6],
  thinking:    [5, 2.5, 3],
  confused:    [2, 0.6, 3],
  surprised:   [7, 0, 1.9],
  embarrassed: [4, 0.35, 3],
  sad:         [10, 0, 3],
  angry:       [9, 0, 1.6],
};

const clips = { idle: idleMotion() };
for (const [emotion, [index, start, duration]] of Object.entries(windows)) {
  const name = 'hiyori_m' + String(index).padStart(2, '0') + '.motion3.json';
  const { Curves } = JSON.parse(new TextDecoder().decode(files['hiyori_pro_zh/runtime/motion/' + name]));
  const curves = new Map(Curves.map(c => [c.Id, c.Segments]));
  clips[emotion] = sample(duration, 20, seconds => {
    const get = id => evaluate(curves.get('Param' + id), start + seconds);
    const arm = side => Math.max(0, Math.min(1, (get('Arm' + side + (index === 6 || index === 8 ? 'B' : 'A')) + 10) / 20));
    const left = arm('L'), right = arm('R');
    // Cubism X is yaw, Y is elevation. Leave room for gaze, speech and the
    // existing 3D hand shapes, and use a conservative range on imported rigs.
    return {
      head: [-get('AngleY') * 0.36, get('AngleX') * 0.44, get('AngleZ') * 0.44].map(v => v * radians),
      upperBody2: [-get('BodyAngleY') * 0.35, get('BodyAngleX') * 0.58, get('BodyAngleZ') * 0.48].map(v => v * radians),
      armL: [0, -0.28 * left, 0.39 * left],
      armR: [0, 0.28 * right, -0.39 * right],
      elbowL: [0, -0.75 * left, 0.08 * left],
      elbowR: [0, 0.75 * right, -0.08 * right],
    };
  });
}

mkdirSync(target, { recursive: true });
writeFileSync(join(target, 'clips.json'), JSON.stringify(clips, null, 2)
  .replace(/\[\s+[-\d,\s]+\]/g, arr => arr.replace(/\s+/g, '')) + '\n');
mkdirSync('public/licenses', { recursive: true });
writeFileSync('public/licenses/airi-motion.txt', [
  'AIRI idle_loop.vrma and emotion mapping',
  source('LICENSE').toString().trim(),
  'Additional motion curves adapted from Hiyori PRO by Live2D (illustration by Kani Biimu).',
  'Live2D sample terms apply separately. See https://www.live2d.com/zh-CHS/download/sample-data/',
].join('\n\n') + '\n');
console.log('Converted ' + Object.keys(clips).length + ' motion clips to ' + target);
