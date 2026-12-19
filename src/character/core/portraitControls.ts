import type { CharacterSystem } from './CharacterSystem';

export type PortraitTap = (reaction: 'happy' | 'surprised') => void;

/** A wheel notch moves by a fraction of the distance, even at close range. */
export function wheelZoomDelta(event: Pick<WheelEvent, 'deltaMode' | 'deltaY'>, distance: number, height: number): number {
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1;
  const pixels = Math.max(-240, Math.min(240, event.deltaY * unit));
  return distance * Math.expm1(pixels * 0.0012);
}

/** Bind only the WebGL surface. Panels and chat keep their own pointer and scroll events. */
export function bindPortraitControls(system: CharacterSystem, clothInteraction: boolean, onTap?: PortraitTap): () => void {
  const canvas = system.stage.element;
  const host = canvas.ownerDocument.defaultView;
  let drag: { id: number; x: number; y: number; cloth: boolean; moved: boolean } | null = null;
  let tapTimer: ReturnType<typeof setTimeout> | undefined;
  const ndc = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    return { x: ((e.clientX - rect.left) / rect.width) * 2 - 1, y: 1 - ((e.clientY - rect.top) / rect.height) * 2 };
  };

  const down = (e: PointerEvent) => {
    if (drag || e.button !== 0 || !e.isPrimary || e.ctrlKey || e.metaKey) return;
    clearTimeout(tapTimer);
    let cloth = false;
    if (e.shiftKey && clothInteraction) {
      const { x, y } = ndc(e);
      cloth = system.grabClothAt(x, y);
    }
    if (!cloth && system.isViewLocked) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, cloth, moved: false };
    canvas.style.cursor = 'grabbing';
    e.preventDefault();
  };
  const move = (e: PointerEvent) => {
    if (!drag || drag.id !== e.pointerId) return;
    if (drag.cloth) {
      const { x, y } = ndc(e);
      system.dragClothTo(x, y);
      return;
    }
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
    drag.moved = true;
    // Orbit opposite the horizontal drag so the character turns with the hand.
    const speed = Math.PI / Math.max(240, Math.min(540, canvas.clientWidth * 0.48));
    system.orbitBy((drag.x - e.clientX) * speed, (e.clientY - drag.y) * speed * 0.75);
    drag.x = e.clientX;
    drag.y = e.clientY;
  };
  const finish = (e?: PointerEvent) => {
    if (!drag || (e && drag.id !== e.pointerId)) return;
    const { id, cloth } = drag;
    if (onTap && e?.type === 'pointerup' && !cloth && !e.shiftKey && !drag.moved
      && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) {
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      // Give a double-click priority. Only hit-test a confirmed tap, never
      // every pointer move or a drag on the transparent background.
      tapTimer = setTimeout(() => {
        if (system.alphaAt(x, y) < 32) return;
        const neck = system.slotScreenY('NECK');
        onTap(neck === null || y < neck ? 'happy' : 'surprised');
      }, 260);
    }
    drag = null;
    if (cloth) system.releaseCloth();
    if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    canvas.style.cursor = 'grab';
  };
  const blur = () => {
    clearTimeout(tapTimer);
    finish();
  };
  const wheel = (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey || system.isViewLocked || !e.deltaY) return;
    clearTimeout(tapTimer);
    e.preventDefault();
    system.zoomPortraitBy(wheelZoomDelta(e, system.stage.orbit.distance, canvas.clientHeight));
  };
  const reset = () => {
    clearTimeout(tapTimer);
    system.resetView();
  };

  canvas.style.cursor = 'grab';
  canvas.style.touchAction = 'none';
  canvas.addEventListener('pointerdown', down);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
  canvas.addEventListener('lostpointercapture', finish);
  canvas.addEventListener('wheel', wheel, { passive: false });
  canvas.addEventListener('dblclick', reset);
  host?.addEventListener('blur', blur);
  return () => {
    blur();
    canvas.style.cursor = '';
    canvas.style.touchAction = '';
    canvas.removeEventListener('pointerdown', down);
    canvas.removeEventListener('pointermove', move);
    canvas.removeEventListener('pointerup', finish);
    canvas.removeEventListener('pointercancel', finish);
    canvas.removeEventListener('lostpointercapture', finish);
    canvas.removeEventListener('wheel', wheel);
    canvas.removeEventListener('dblclick', reset);
    host?.removeEventListener('blur', blur);
  };
}
