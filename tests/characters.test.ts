/**
 * Character pipeline tests: skeleton normalisation across naming conventions,
 * chain classification, the ZIP reader, and (when present locally) the real
 * archives the user supplied. Run: node --import tsx --test tests/characters.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MeshBasicMaterial, Texture, TextureLoader, Vector3 } from "three";
import { planSeat } from "../src/character/scene/Seating";
import { mapHumanoid, parseBoneName, REQUIRED_BODY_SLOTS } from "../shared/character/humanoid";
import { analyzeRig } from "../shared/character/profile";
import type { RigBone, RigDescription, Vec3 } from "../shared/character/rig";
import { importCharacter } from "../character_import/importer";
import { AVATAR_SAMPLE_B_ID, DEFAULT_CHARACTER_ID, VITA_ID } from "../shared/character/default";
import { AppSettingsStore, normalizeSettings } from "../settings/appSettings";
import { PoseStore } from "../runtime/poseStore";
import { isSeatSelection, STYLES_FOR_SEAT, type PoseInput } from "../shared/character/pose";
import { restoreChatPose, notifyChatPose } from "../src/lib/chatPose";
import type { CharacterSystem } from "../src/character/core/CharacterSystem";
import vita from "../src/character/config/vita.json";
import avatarSampleB from "../src/character/config/avatarSampleB.json";
import { ModelTextures, qualityProfile } from "../src/character/core/quality";
import { prepareAvatarSampleBMouth, prepareVita } from "../src/character/face/vroidMouth";
import { loadPmx } from "../src/character/loaders/PmxLoader";
import { FramePacer } from "../src/character/core/FramePacer";
import { MorphController } from "../src/character/face/MorphController";
import { fitAvatarSampleBSleeves } from "../src/character/animation/avatarSampleBSleeves";

test("Auto preserves detail at 150% scaling after one graphics failure", () => {
  for (const base of ["low", "balanced"] as const) {
    const normal = qualityProfile("auto", 0, base);
    const recovered = qualityProfile("auto", 1, base);
    assert.ok(recovered.targetFps <= normal.targetFps);
    assert.equal(recovered.targetFps, 30);
    assert.equal(recovered.motionFps, 60);
    assert.equal(recovered.cloth, false);
    for (const profile of [normal, recovered]) {
      assert.ok(profile.maxPixelRatio >= 1.5);
      assert.equal(profile.antialias, true);
      assert.ok(profile.maxTextureSize >= 2048 || profile.maxTextureSize === 0);
    }
    assert.equal(qualityProfile("auto", 3, base).level, "potato");
  }
  assert.equal(qualityProfile("auto", 1, "low").shadows, false);
  assert.equal(qualityProfile("low").motionFps, undefined);
  assert.equal(qualityProfile("auto", 2, "low").level, "potato");
  for (const preset of ["potato", "low", "balanced", "high"] as const) {
    assert.equal(qualityProfile(preset, 3).level, preset);
  }
});

test("the display clock preserves frame counts, handles a speech transition and drops missed frames", () => {
  for (const hz of [60, 75, 120, 144]) {
    for (const fps of [24, 30, 60]) {
      const pacing = new FramePacer();
      pacing.reset(0);
      let frames = 0, time = 0;
      for (let i = 1; i <= hz * 3; i++) {
        const delta = pacing.step(i * 1000 / hz, fps);
        if (delta > 0) frames++;
        time += delta;
      }
      assert.equal(frames, fps * 3);
      assert.ok(Math.abs(time - 3) < 0.001);
    }
  }
  const pacing = new FramePacer();
  pacing.reset(0);
  assert.equal(pacing.step(16, 30), 0);
  assert.ok(pacing.step(17, 60) > 0);
  assert.ok(pacing.step(400, 60) > 0);
  assert.equal(pacing.step(401, 60), 0);
});

test("materials share each atlas during loading and release it once per character", () => {
  const loader = new TextureLoader();
  loader.load = () => new Texture<HTMLImageElement>();
  const model = new ModelTextures(2048, loader);
  const other = new ModelTextures(0, loader);
  const face = model.load("face.png");
  let disposed = 0;
  face.addEventListener("dispose", () => disposed++);
  assert.equal(model.load("face.png"), face);
  assert.notEqual(model.load("body.png"), face);
  assert.notEqual(other.load("face.png"), face);
  other.dispose();
  assert.equal(disposed, 0);
  model.dispose();
  assert.equal(disposed, 1);
});

test("Sample B’s jaw follows the vowel poses without tinting the whites of the eyes", async t => {
  const directory = path.resolve("public/characters", AVATAR_SAMPLE_B_ID);
  t.mock.method(globalThis, "fetch", async (file: string) => new Response(fs.readFileSync(file)));
  const model = await loadPmx({
    modelUrl: path.join(directory, avatarSampleB.model.file),
    textureMapUrl: path.join(directory, avatarSampleB.model.textureMap),
    createMaterial: () => new MeshBasicMaterial(),
  });
  const { geometry } = model.mesh;
  const { position, uv } = geometry.attributes;
  const face = model.materials.find(m => m.name.includes("Face_00_SKIN"))!;
  const inside = model.materials.find(m => m.name.includes("FaceMouth"))!;
  let chin = geometry.index!.getX(face.start);
  for (let i = face.start; i < face.start + face.count; i++) {
    const id = geometry.index!.getX(i);
    if (position.getY(id) < position.getY(chin)) chin = id;
  }
  prepareAvatarSampleBMouth(model);
  const jaw = (vowel: string) => {
    const slot = model.vertexMorphs.get("Fcl_MTH_" + vowel)!;
    return geometry.morphAttributes.position[slot.morphTargetIndex];
  };
  assert.ok(jaw("A").getY(chin) < jaw("I").getY(chin));
  assert.ok(jaw("A").getZ(chin) < 0);
  assert.ok(model.vertexMorphs.has(avatarSampleB.morphs.map.mouthClose));
  let eye = false, shaded = false;
  for (let i = inside.start; i < inside.start + inside.count; i++) {
    const id = geometry.index!.getX(i);
    const color = geometry.attributes.color;
    if (uv.getY(id) > 0.25) {
      assert.equal(color.getX(id) + color.getY(id) + color.getZ(id), 3);
      eye = true;
    } else if (color.getX(id) < 0.5) {
      shaded = true;
    }
  }
  assert.ok(eye && shaded);

  const sleeve = model.materials.find(m => m.name.includes("_CLOTH"))!;
  const cuff = () => {
    let extent = 0;
    for (let i = sleeve.start; i < sleeve.start + sleeve.count; i++) {
      extent = Math.max(extent, Math.abs(position.getX(geometry.index!.getX(i))));
    }
    return extent;
  };
  const before = cuff();
  fitAvatarSampleBSleeves(model);
  assert.ok(before > 7.3 && cuff() < 7.2 && cuff() > 7);

  // Compare the compact face against the original PMX blend at every
  // vertex, including unrelated vertices in clothing and hands.
  const rest = position.array.slice();
  const a = jaw("A").array, e = jaw("E").array;
  const morphs = new MorphController(model, true);
  assert.equal(geometry.morphAttributes.position, undefined);
  morphs.begin();
  morphs.add("Fcl_MTH_A", 0.5);
  morphs.add("Fcl_MTH_E", 0.25);
  morphs.commitVertexMorphs();
  for (let i = 0; i < rest.length; i++) {
    assert.ok(Math.abs(position.array[i] - rest[i] - a[i] * 0.5 - e[i] * 0.25) < 0.000005);
  }
  morphs.begin();
  morphs.commitVertexMorphs();
  assert.deepEqual(position.array, rest);
});

test("AIRI B stays selectable with its own rig, license and every texture bundled", () => {
  assert.equal(avatarSampleB.id, AVATAR_SAMPLE_B_ID);
  assert.equal(avatarSampleB.model.modelName, "AvatarSample_B");
  assert.ok(avatarSampleB.skeleton.humanoid.HEAD.bone);
  assert.ok(avatarSampleB.model.morphCount > 0);
  const directory = path.resolve("public/characters", AVATAR_SAMPLE_B_ID);
  const model = fs.readFileSync(path.join(directory, avatarSampleB.model.file));
  assert.equal(model.toString("ascii", 0, 4), "PMX ");
  const map = JSON.parse(fs.readFileSync(path.join(directory, avatarSampleB.model.textureMap), "utf8"));
  assert.equal(Object.keys(map.textures).length, avatarSampleB.model.textures.referenced);
  for (const relative of Object.values<string>(map.textures)) {
    assert.ok(fs.statSync(path.join(directory, relative)).size > 0);
  }
  const meta = JSON.parse(fs.readFileSync(path.join(directory, "LICENSE.txt"), "utf8"));
  assert.equal(meta.title, "AvatarSample_B");
});

test("Vita ships offline with her textures, speaking rig and license", async t => {
  assert.equal(DEFAULT_CHARACTER_ID, "vita");
  assert.equal(vita.id, VITA_ID);
  assert.equal(vita.id, DEFAULT_CHARACTER_ID);
  const directory = path.resolve("public/characters", vita.id);
  assert.equal(fs.existsSync(path.resolve("public/characters/avatarsample-a")), false);
  const textureMapUrl = path.join(directory, vita.model.textureMap);
  const map = JSON.parse(fs.readFileSync(textureMapUrl, "utf8"));
  assert.equal(Object.keys(map.textures).length, vita.model.textures.referenced);
  for (const relative of Object.values<string>(map.textures)) {
    assert.ok(fs.statSync(path.join(directory, relative)).size > 0);
  }
  const meta = JSON.parse(fs.readFileSync(path.join(directory, "LICENSE.txt"), "utf8"));
  assert.equal(meta.title, "ヴィータ");
  const permissions = new URL(meta.otherLicenseUrl).searchParams;
  assert.equal(permissions.get("redistribution"), "allow");
  assert.equal(permissions.get("modification"), "allow");
  t.mock.method(globalThis, "fetch", async (file: string) => new Response(fs.readFileSync(file)));
  const model = await loadPmx({
    modelUrl: path.join(directory, vita.model.file), textureMapUrl,
    createMaterial: () => new MeshBasicMaterial(),
  });
  const { geometry } = model.mesh;
  const position = geometry.attributes.position;
  for (const { bone } of Object.values(vita.skeleton.humanoid)) assert.ok(model.boneIndexByName.has(bone), bone);
  for (const name of Object.values(vita.morphs.map)) assert.ok(model.vertexMorphs.has(name), name);
  const face = model.materials.find(m => m.name.includes("Face_00_SKIN"))!;
  let chin = geometry.index!.getX(face.start);
  for (let i = face.start; i < face.start + face.count; i++) {
    const id = geometry.index!.getX(i);
    if (position.getY(id) < position.getY(chin)) chin = id;
  }
  prepareVita(model);
  const rest = position.getY(chin);
  const morphs = new MorphController(model, true);
  assert.equal(geometry.morphAttributes.position, undefined);
  const travel = (name: string) => {
    morphs.begin();
    morphs.add(name, 0.8);
    morphs.commitVertexMorphs();
    return rest - position.getY(chin);
  };
  const { visemeA, visemeE, visemeI, visemeO, visemeU, blink } = vita.morphs.map;
  for (const name of [visemeA, visemeE, visemeI, visemeO, visemeU]) assert.ok(travel(name) > 0);
  assert.ok(travel(visemeO) > travel(visemeI));
  assert.equal(travel(blink), 0);
});

const sofa: PoseInput = {
  characterId: VITA_ID, name: "Sofa", space: "bind", tags: [], motion: 0.6,
  seat: { seat: "sofa", style: "crossed", side: -1 },
  bones: { "slot:LEFT_HAND": [0, 0, 0, 1] }, translations: { "slot:HIPS": [0, -3.5, 0] },
};

test("sideways seating plants both feet beyond the cushion on either side", () => {
  for (const seat of ["chair", "sofa"] as const) {
    for (const side of [1, -1] as const) {
      const plan = planSeat(seat, "sideSaddle", {
        hipL: new Vector3(1, 10, 0), hipR: new Vector3(-1, 10, 0),
        kneeL: new Vector3(1, 5.6, 0), ankleL: new Vector3(1, 1, 0),
        thigh: 4.4, shin: 4.6, ankleHeight: 1, floorY: 0, height: 16,
      }, side);
      for (const leg of Object.values(plan.legs)) {
        assert.ok(leg.target.z > plan.prop.frontZ + 0.75);
        assert.ok(Math.abs(leg.target.y - 1) < 1e-6);
      }
      assert.ok(plan.hands.LEFT!.target.distanceTo(plan.hands.RIGHT!.target) > 1);
    }
  }
});

test("saving a sofa restores the prop, pose, side and motion per character after restart", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-pose-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new PoseStore(dir);
  await store.initialize();
  const [first, second] = await Promise.all([
    store.save(sofa),
    store.save({ ...sofa, characterId: AVATAR_SAMPLE_B_ID, name: "Chair", seat: { seat: "chair", style: "upright", side: 1 } }),
  ]);
  const restored = new PoseStore(dir);
  await restored.initialize();
  assert.deepEqual(restored.current(VITA_ID), JSON.parse(JSON.stringify(first)));
  assert.equal(restored.current(AVATAR_SAMPLE_B_ID)?.id, second.id);
  await assert.rejects(restored.select(VITA_ID, second.id), /unavailable/);
  assert.equal(restored.current(VITA_ID)?.id, first.id);
  await restored.select(VITA_ID, null);
  assert.equal(restored.current(VITA_ID), null);
  assert.equal(restored.list(VITA_ID).length, 1);
  await restored.select(VITA_ID, first.id);
  assert.equal(restored.list(VITA_ID)[0].active, true);
  await restored.remove(first.id);
  await restored.initialize();
  assert.equal(restored.current(VITA_ID), null);
  assert.equal(restored.current(AVATAR_SAMPLE_B_ID)?.id, second.id);
});

test("legacy poses load without a seat and invalid furniture cannot replace the current pose", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-legacy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "character"));
  const legacy = { id: "legacy", characterId: VITA_ID, name: "Wave", bones: sofa.bones, tags: [] };
  fs.writeFileSync(path.join(dir, "character", "poses.v1.json"), JSON.stringify({ poses: [legacy] }));
  const store = new PoseStore(dir);
  await store.initialize();
  assert.equal(store.current(VITA_ID), null);
  assert.deepEqual(await store.select(VITA_ID, legacy.id), legacy);
  await assert.rejects(store.save({ ...sofa, seat: { seat: "sofa", style: "hugKnees", side: 1 } }), /Invalid seat/);
  assert.deepEqual(store.current(VITA_ID), legacy);
  for (const [seat, styles] of Object.entries(STYLES_FOR_SEAT)) {
    for (const style of styles) for (const side of [1, -1]) assert.ok(isSeatSelection({ seat, style, side }));
  }
  assert.equal(isSeatSelection({ seat: "constructor", style: "relaxed", side: 1 }), false);
  assert.equal(isSeatSelection({ seat: "sofa", style: "relaxed", side: 0 }), false);
});

test("a failed disk write leaves the last saved chat selection intact", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-pose-error-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new PoseStore(dir);
  const saved = await store.save(sofa);
  const folder = path.join(dir, "character");
  fs.renameSync(folder, path.join(dir, "backup"));
  fs.writeFileSync(folder, "file instead of directory");
  await assert.rejects(store.select(VITA_ID, null));
  assert.equal(store.current(VITA_ID)?.id, saved.id);
  fs.unlinkSync(folder);
  await store.select(VITA_ID, null);
  assert.equal(store.current(VITA_ID), null);
});

test("an older request cannot override a Studio save that arrives during character load", async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const calls: unknown[] = [];
  const system = { characterId: VITA_ID, restorePose: (pose: unknown) => calls.push(pose) } as unknown as CharacterSystem;
  let finish!: (value: Response) => void;
  t.mock.method(globalThis, "fetch", () => new Promise<Response>(resolve => { finish = resolve; }));
  const loading = restoreChatPose(system, "chat", controller.signal);
  const saved = { ...sofa, id: "chosen", createdAt: "a", updatedAt: "a" };
  notifyChatPose(AVATAR_SAMPLE_B_ID, null);
  notifyChatPose(VITA_ID, saved);
  for (let i = 0; i < 100 && !calls.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  finish(Response.json({ pose: { ...saved, id: "previous" } }));
  await loading;
  assert.deepEqual(calls, [saved]);
});

test("every launch starts with Vita, keeping other preferences and allowing a session switch", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-startup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(normalizeSettings({}).character.activeCharacterId, DEFAULT_CHARACTER_ID);
  const store = new AppSettingsStore(dir);
  assert.equal((await store.initialize()).character.activeCharacterId, DEFAULT_CHARACTER_ID);
  for (const activeCharacterId of ["avatarsample-a", AVATAR_SAMPLE_B_ID, "evelyn", "custom-avatar"]) {
    const session = await store.update({ character: { activeCharacterId, eyeFollowCursor: false }, graphics: { quality: "low" } });
    assert.equal(session.character.activeCharacterId, activeCharacterId);
    const restart = await new AppSettingsStore(dir).initialize();
    assert.equal(restart.character.activeCharacterId, DEFAULT_CHARACTER_ID);
    assert.equal(restart.character.eyeFollowCursor, false);
    assert.equal(restart.graphics.quality, "low");
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "app-settings.v3.json"), "utf8"));
    assert.equal(saved.character.activeCharacterId, DEFAULT_CHARACTER_ID);
  }
});

/** Build a tiny humanoid skeleton with a naming function. */
function skeleton(name: (part: string, side?: "L" | "R") => string): RigBone[] {
  const bones: RigBone[] = [];
  const add = (n: string, parent: number, position: Vec3) => {
    bones.push({ index: bones.length, name: n, englishName: "", parent, position, flags: 0x1b });
    return bones.length - 1;
  };
  const hips = add(name("hips"), -1, [0, 10, 0]);
  const spine = add(name("spine"), hips, [0, 11, 0]);
  const chest = add(name("chest"), spine, [0, 13, 0]);
  const neck = add(name("neck"), chest, [0, 15, 0]);
  add(name("head"), neck, [0, 16, 0]);
  for (const side of ["L", "R"] as const) {
    const s = side === "L" ? 1 : -1;
    const shoulder = add(name("shoulder", side), chest, [s * 0.8, 14.5, 0]);
    const arm = add(name("upperarm", side), shoulder, [s * 1.6, 14.4, 0]);
    const fore = add(name("forearm", side), arm, [s * 4, 12.5, 0]);
    const hand = add(name("hand", side), fore, [s * 6, 10.8, 0]);
    for (const [fi, finger] of ["thumb", "index", "middle", "ring", "little"].entries()) {
      let parent = hand;
      for (let j = 1; j <= 3; j += 1) parent = add(name(`${finger}${j}`, side), parent, [s * (6.4 + j * 0.3), 10.6 - fi * 0.05, 0.2 - fi * 0.1]);
    }
    const thigh = add(name("thigh", side), hips, [s * 0.9, 9.5, 0]);
    const calf = add(name("calf", side), thigh, [s * 0.95, 5, 0]);
    const foot = add(name("foot", side), calf, [s * 1, 0.8, 0]);
    add(name("toe", side), foot, [s * 1, 0.1, 0.9]);
  }
  return bones;
}

const CONVENTIONS: Record<string, (part: string, side?: "L" | "R") => string> = {
  mixamo: (p, s) => {
    const sideWord = s === "L" ? "Left" : s === "R" ? "Right" : "";
    const map: Record<string, string> = { hips: "Hips", spine: "Spine", chest: "Spine1", neck: "Neck", head: "Head", shoulder: "Shoulder", upperarm: "Arm", forearm: "ForeArm", hand: "Hand", thigh: "UpLeg", calf: "Leg", foot: "Foot", toe: "ToeBase" };
    const finger = /^(thumb|index|middle|ring|little)(\d)$/.exec(p);
    if (finger) return `mixamorig:${sideWord}Hand${finger[1] === "little" ? "Pinky" : finger[1][0].toUpperCase() + finger[1].slice(1)}${finger[2]}`;
    return `mixamorig:${sideWord}${map[p]}`;
  },
  vroid: (p, s) => {
    const map: Record<string, string> = { hips: "Hips", spine: "Spine", chest: "Chest", neck: "Neck", head: "Head", shoulder: "Shoulder", upperarm: "UpperArm", forearm: "LowerArm", hand: "Hand", thigh: "UpperLeg", calf: "LowerLeg", foot: "Foot", toe: "ToeBase" };
    const finger = /^(thumb|index|middle|ring|little)(\d)$/.exec(p);
    const part = finger ? `${finger[1][0].toUpperCase()}${finger[1].slice(1)}${finger[2]}` : map[p];
    return `J_Bip_${s ?? "C"}_${part}`;
  },
  blender: (p, s) => {
    const map: Record<string, string> = { hips: "hips", spine: "spine", chest: "chest", neck: "neck", head: "head", shoulder: "shoulder", upperarm: "upper_arm", forearm: "forearm", hand: "hand", thigh: "thigh", calf: "shin", foot: "foot", toe: "toe" };
    const finger = /^(thumb|index|middle|ring|little)(\d)$/.exec(p);
    const part = finger ? `${finger[1] === "little" ? "pinky" : finger[1]}.0${finger[2]}` : map[p];
    return s ? `${part}.${s}` : part;
  },
  biped: (p, s) => {
    const map: Record<string, string> = { hips: "Pelvis", spine: "Spine", chest: "Spine1", neck: "Neck", head: "Head", shoulder: "Clavicle", upperarm: "UpperArm", forearm: "Forearm", hand: "Hand", thigh: "Thigh", calf: "Calf", foot: "Foot", toe: "Toe0" };
    const finger = /^(thumb|index|middle|ring|little)(\d)$/.exec(p);
    if (finger) return `Bip01 ${s} Finger${["thumb", "index", "middle", "ring", "little"].indexOf(finger[1])}${finger[2] === "1" ? "" : Number(finger[2]) - 1}`;
    return s ? `Bip01 ${s} ${map[p]}` : `Bip01 ${map[p]}`;
  },
  mmdEnglish: (p, s) => {
    const map: Record<string, string> = { hips: "center", spine: "upper body", chest: "upper body2", neck: "neck", head: "head", shoulder: "shoulder", upperarm: "arm", forearm: "elbow", hand: "wrist", thigh: "leg", calf: "knee", foot: "ankle", toe: "toe" };
    const finger = /^(thumb|index|middle|ring|little)(\d)$/.exec(p);
    const part = finger ? `${finger[1] === "index" ? "fore" : finger[1] === "ring" ? "third" : finger[1]}${finger[1] === "thumb" ? Number(finger[2]) - 1 : finger[2]}` : map[p];
    return s ? `${part}_${s}` : part;
  },
};

for (const [convention, namer] of Object.entries(CONVENTIONS)) {
  test(`humanoid mapping: ${convention} names map every core bone and finger`, () => {
    const bones = skeleton(namer);
    const mapping = mapHumanoid(bones);
    const missing = REQUIRED_BODY_SLOTS.filter((slot) => !mapping.slots[slot]);
    assert.deepEqual(missing, [], `${convention}: missing ${missing.join(", ")}`);
    assert.equal(mapping.slots.LEFT_UPPER_LEG.bone, namer("thigh", "L"));
    assert.equal(mapping.slots.LEFT_LOWER_LEG.bone, namer("calf", "L"));
    assert.equal(mapping.slots.RIGHT_HAND.bone, namer("hand", "R"));
    const fingerSlots = Object.keys(mapping.slots).filter((s) => /(THUMB|INDEX|MIDDLE|RING|LITTLE)_/.test(s));
    assert.equal(fingerSlots.length, 30, `${convention}: ${fingerSlots.length} finger joints`);
  });
}

test("geometry fallback maps a skeleton with meaningless names", () => {
  let n = 0;
  const bones = skeleton(() => `bone_${n++}`);
  const mapping = mapHumanoid(bones);
  for (const slot of ["LEFT_UPPER_LEG", "RIGHT_LOWER_LEG", "LEFT_UPPER_ARM", "RIGHT_HAND", "HEAD"]) {
    assert.ok(mapping.slots[slot], `${slot} should be inferred`);
    assert.equal(mapping.slots[slot].method, "geometry");
  }
  // Left must really be the +X side.
  assert.ok(bones[mapping.slots.LEFT_HAND.index].position[0] > 0);
});

test("side parsing handles common conventions", () => {
  assert.deepEqual(parseBoneName("左腕"), { side: "LEFT", core: "腕" });
  assert.equal(parseBoneName("mixamorig:RightForeArm").side, "RIGHT");
  assert.equal(parseBoneName("upper_arm.L").side, "LEFT");
  assert.equal(parseBoneName("J_Bip_R_Hand").side, "RIGHT");
  assert.equal(parseBoneName("Bip01 L Calf").side, "LEFT");
  assert.equal(parseBoneName("Hand_R").side, "RIGHT");
});

test("missing fingers are reported, not faked", () => {
  const bones = skeleton(CONVENTIONS.mixamo).filter((b) => !/Hand(Thumb|Index|Middle|Ring|Pinky)/.test(b.name));
  bones.forEach((b, i) => (b.index = i));
  // Re-link parents after filtering.
  const names = skeleton(CONVENTIONS.mixamo);
  for (const bone of bones) {
    const original = names.find((b) => b.name === bone.name)!;
    bone.parent = original.parent >= 0 ? bones.findIndex((b) => b.name === names[original.parent].name) : -1;
  }
  const rig: RigDescription = { format: "pmx", modelName: "t", englishModelName: "t", vertexCount: 0, bones, bodies: [], joints: [], morphs: [], materials: [], weightedBones: [] };
  const analysis = analyzeRig(rig);
  const fingers = analysis.items.find((i) => i.feature === "Individual fingers")!;
  assert.equal(fingers.status, "unsupported");
  assert.match(fingers.detail, /does not contain finger bones/);
});

// ---- the user's real archives (local only; skipped when absent) -------------
const ARCHIVES = ["ZSHCchUKIw.zip", "xPIr9pYwoU.zip", "RoL6mVzkCH.zip", "1745385427487.zip", "9y5Huh14gN.zip", "1737477261288 (1).zip", "1737513796662.zip"]
  .map((name) => path.join(os.homedir(), "Downloads", name))
  .filter((file) => fs.existsSync(file));

test("imports every supplied archive with a full humanoid and physics", { skip: ARCHIVES.length === 0 ? "archives not present" : false, timeout: 300_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-chars-"));
  try {
    for (const archive of ARCHIVES) {
      const { profile } = await importCharacter({ source: archive, charactersRoot: root });
      const body = profile.report.items.find((i) => i.feature === "Humanoid body")!;
      assert.equal(body.status, "supported", `${profile.displayName}: ${body.detail}`);
      const fingers = profile.report.items.find((i) => i.feature === "Individual fingers")!;
      assert.equal(fingers.status, "supported", `${profile.displayName}: ${fingers.detail}`);
      assert.ok(profile.physics.chains.some((c) => c.class === "hair"), `${profile.displayName}: no hair chain`);
      assert.ok(profile.physics.colliders.length > 10, `${profile.displayName}: colliders`);
      assert.ok(fs.existsSync(path.join(root, profile.id, "model.pmx")));
      assert.ok(profile.source.restrictions.includes("No redistribution"));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
