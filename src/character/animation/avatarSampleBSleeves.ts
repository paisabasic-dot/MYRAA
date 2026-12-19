import { MathUtils } from 'three';
import type { PmxModel } from '../loaders/pmxTypes';

/** On Avatar Sample B the oversized cuffs reach beyond the thumb joint.
 * Pull the ends back slightly in the bind pose, fading to zero at the
 * forearms so the cuffs stay attached as the wrists bend. */
export function fitAvatarSampleBSleeves(model: PmxModel): void {
  const cloth = model.materials.find(m => m.name.includes('_CLOTH'));
  const { index, attributes: { position } } = model.mesh.geometry;
  if (!cloth || !index) return;
  const seen = new Set<number>();
  for (let i = cloth.start; i < cloth.start + cloth.count; i++) {
    const id = index.getX(i);
    const x = position.getX(id);
    if (Math.abs(x) < 5 || seen.has(id)) continue;
    seen.add(id);
    position.setX(id, x - Math.sign(x) * 0.30 * MathUtils.smoothstep(Math.abs(x), 5, 7.05));
  }
}
