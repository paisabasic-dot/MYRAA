import * as THREE from 'three';
import type { PmxModel } from '../loaders/pmxTypes';

/** Apply once at load, before compacting morphs or uploading the mesh. */
export function prepareAvatarSampleBMouth(model: PmxModel): void {
  prepareMouth(model, false);
}

export function prepareVita(model: PmxModel): void {
  // Vita's skin, mouth and eye whites are opaque in the original VRM.
  // Draw them before translucent brows and lashes to prevent dark halos.
  const { material } = model.mesh;
  if (Array.isArray(material)) {
    for (const { name, index } of model.materials) {
      const layer = material[index];
      if (/FaceMouth|EyeWhite|Face_00_SKIN/.test(name)) layer.transparent = false;
      // The remaining layers are cutouts or thin sheets. Avoid drawing
      // every hair strand, eye overlay and piece of clothing twice.
      layer.forceSinglePass = true;
    }
  }
  prepareMouth(model, true);
}

function prepareMouth(model: PmxModel, vita: boolean): void {
  const group = model.materials.find(m => m.name.includes('FaceMouth'));
  const { geometry, material } = model.mesh;
  const index = geometry.index;
  if (!group || !index || !Array.isArray(material)) return;
  const { position, uv } = geometry.attributes;
  const colors = new THREE.BufferAttribute(new Float32Array(position.count * 3).fill(1), 3);
  // Lower lip travel in this rig's local units, measured at the lip seam.
  const travel = vita
    ? { A: 0.126, E: 0.054, I: 0.012, O: 0.157, U: 0.057 }
    : { A: 0.10, E: 0.14, I: 0.016, O: 0.142, U: 0.049 };
  const vowels = Object.entries(travel).map(([v, drop]) => {
    const slot = model.vertexMorphs.get('Fcl_MTH_' + v);
    return { drop, offsets: slot && geometry.morphAttributes.position[slot.morphTargetIndex] };
  });
  const seen = new Set<number>();
  for (let i = group.start; i < group.start + group.count; i++) {
    const id = index.getX(i);
    if (seen.has(id)) continue;
    seen.add(id);
    const u = uv.getX(id);
    const v = 1 - uv.getY(id);
    // Vita has a dedicated mouth texture. Sample B uses the bottom
    // quarter of an atlas shared with its eye whites.
    if (!vita && v < 0.75) continue;
    if (vita ? u < 0.5 && v < 0.5 : u < 0.60 && v < 0.88) {
      // The authored upper teeth follow the top lip almost completely.
      // Keep the incisors near the skull as the lip lifts away from them.
      if (v < (vita ? 0.25 : 0.812)) {
        for (const { offsets } of vowels) {
          if (offsets) offsets.setY(id, offsets.getY(id) * 0.48);
        }
      }
      colors.setXYZ(id, 0.68, 0.60, 0.57);
    } else {
      // Fade the tongue into the shadow at the back of the mouth. The
      // whole cavity fits inside only a couple of the global AO grid cells.
      const depth = THREE.MathUtils.smoothstep(position.getZ(id), vita ? 0.82 : 0.71, vita ? 1.08 : 0.91);
      const light = 0.095 + depth * 0.61;
      colors.setXYZ(id, light, light * 0.58, light * 0.66);
    }
  }
  geometry.setAttribute('color', colors);
  material[group.index].vertexColors = true;

  // This avatar has no jaw bone. Its vowel poses move the lips but leave
  // the tip of the chin stationary. Extend them down and back along the
  // jaw's arc, fading out at the neck, cheeks and authored lower lip.
  const face = model.materials.find(m => m.name.includes('Face_00_SKIN'));
  if (!face) return;
  const { smoothstep, lerp } = THREE.MathUtils;
  for (let i = face.start; i < face.start + face.count; i++) {
    const id = index.getX(i);
    if (seen.has(id)) continue;
    seen.add(id);
    const y = position.getY(id);
    const jaw = (1 - smoothstep(y, vita ? 17.25 : 15.51, vita ? 17.54 : 15.76))
      * smoothstep(position.getZ(id), 0.12, vita ? 0.8 : 0.7)
      * (1 - smoothstep(Math.abs(position.getX(id)), 0.22, 0.79));
    if (!jaw) continue;
    for (const { drop, offsets } of vowels) {
      if (!offsets) continue;
      offsets.setY(id, lerp(offsets.getY(id), -drop * 0.65, jaw));
      offsets.setZ(id, lerp(offsets.getZ(id), -drop * 0.24, jaw));
    }
  }
}
