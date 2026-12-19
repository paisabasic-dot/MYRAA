import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, Focus, Minus, Plus, RotateCcw, ScanFace, SlidersHorizontal, UserRound } from 'lucide-react';
import { Mesh, PlaneGeometry, ShaderMaterial } from 'three';
import { MyraaCharacter } from '../../character/MyraaCharacter';
import type { CharacterSystem } from '../../character/core/CharacterSystem';
import type { CharacterListing } from '../../character/config/registry';

const detailViews = { LEFT_HAND: 'Left hand', RIGHT_HAND: 'Right hand', LEFT_FOOT: 'Feet' };
type Frame = 'full' | 'portrait' | 'face' | keyof typeof detailViews;
const frames = [['full', 'Full body', Focus], ['portrait', 'Portrait', UserRound], ['face', 'Face', ScanFace]] as const;

function frameModel(system: CharacterSystem, frame: Frame) {
  if (frame === 'full') {
    if (system.seatPlan) system.frameSeat();
    else system.frameFullBody({ top: 0.115, bottom: 0.065, restPose: true });
    return;
  }
  const rig = system.rig?.humanoid;
  const bone = frame === 'portrait' ? rig?.UPPER_CHEST ?? rig?.CHEST ?? rig?.SPINE
    : frame === 'face' ? rig?.HEAD : rig?.[frame];
  if (!bone) return system.frameFullBody();
  const distance = frame === 'portrait' ? 0.98 : frame === 'face' ? 0.57 : frame === 'LEFT_FOOT' ? 0.6 : 0.32;
  system.stage.clearPan();
  system.setCameraFocus(bone.bone, system.worldHeight * distance);
  if (frame === 'face' || frame === 'portrait') system.panBy(0, system.worldHeight * 0.035);
}

interface Props {
  character?: CharacterListing;
  system: CharacterSystem | null;
  editing: boolean;
  gizmos: boolean;
  inUse: boolean;
  failed: boolean;
  reloadKey: number;
  onEdit: () => void;
  onSystem: (system: CharacterSystem | null) => void;
  onLoadError: (message: string) => void;
}

export function StudioViewport({ character, system, editing, gizmos, inUse, failed, reloadKey, onEdit, onSystem, onLoadError }: Props) {
  const characterId = character?.id;
  const [frame, setFrame] = useState<Frame>('portrait');
  const [hover, setHover] = useState<{ label: string; x: number; y: number } | null>(null);
  const pointer = useRef<{ x: number; y: number; button: number; moved: boolean; grabbed: boolean; cloth?: boolean } | null>(null);
  const viewport = useRef<HTMLDivElement | null>(null);
  const seated = system?.seatPlan;
  const resetView = useCallback(() => {
    if (!system) return;
    system.setView('front');
    frameModel(system, frame);
  }, [system, frame]);

  useEffect(() => {
    setFrame(editing ? 'full' : 'portrait');
    pointer.current = null;
    setHover(null);
    system?.setView('front');
  }, [system, editing]);

  useEffect(() => {
    if (!system) return;
    frameModel(system, frame);
    if (frame !== 'full' || !viewport.current) return;
    const observer = new ResizeObserver(() => frameModel(system, frame));
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [system, frame, seated]);

  // Place the marker on the model's ground plane so it stays under the
  // feet and the seat when the camera tilts, moves or changes distance.
  useEffect(() => {
    if (!system || frame !== 'full' || system.floorY === null) return;
    const size = system.worldHeight * 0.68;
    const geometry = new PlaneGeometry(size, size);
    const material = new ShaderMaterial({
      transparent: true, depthWrite: false,
      vertexShader: `
        varying vec2 point;
        void main() {
          point = 2.0 * uv - 1.0;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        varying vec2 point;
        void main() {
          float r = length(point);
          float edge = max(0.003, fwidth(r));
          float ring = 1.0 - smoothstep(0.0, edge, abs(r - 0.91));
          float glow = 1.0 - smoothstep(0.0, 0.94, r);
          gl_FragColor = vec4(0.55, 0.62, 0.97, 0.25 * ring + 0.18 * glow);
        }`,
    });
    const marker = new Mesh(geometry, material);
    marker.rotation.x = -Math.PI / 2;
    marker.position.y = system.floorY - 0.02;
    marker.renderOrder = -1;
    system.stage.scene.add(marker);
    return () => {
      marker.removeFromParent();
      geometry.dispose();
      material.dispose();
    };
  }, [system, frame]);

  // Keyboard camera: WASD orbit, Q/E zoom, R/F up/down, Z/C left/right, Home reset.
  useEffect(() => {
    if (!system) return;
    const held = new Set<string>();
    let raf = 0;
    let last = performance.now();
    const step = () => {
      raf = 0;
      const now = performance.now();
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      if (held.size === 0) return;
      raf = requestAnimationFrame(step);
      const h = system.worldHeight;
      const fast = held.has('shift') ? 2.2 : 1;
      let yaw = 0;
      let pitch = 0;
      let zoom = 0;
      let panX = 0;
      let panY = 0;
      if (held.has('a')) yaw -= 1.8 * dt * fast;
      if (held.has('d')) yaw += 1.8 * dt * fast;
      if (held.has('w')) pitch += 1.1 * dt * fast;
      if (held.has('s')) pitch -= 1.1 * dt * fast;
      if (held.has('q')) zoom -= h * 0.9 * dt * fast;
      if (held.has('e')) zoom += h * 0.9 * dt * fast;
      if (held.has('r')) panY += h * 0.5 * dt * fast;
      if (held.has('f')) panY -= h * 0.5 * dt * fast;
      if (held.has('z')) panX -= h * 0.5 * dt * fast;
      if (held.has('c')) panX += h * 0.5 * dt * fast;
      if (yaw || pitch) system.orbitBy(yaw, pitch);
      if (zoom) system.zoomBy(zoom);
      if (panX || panY) system.panBy(panX, panY);
    };
    const typing = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
    };
    const down = (e: KeyboardEvent) => {
      if (e.defaultPrevented || typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === 'home') {
        e.preventDefault();
        resetView();
        return;
      }
      if ('wasdqerfzc'.includes(key) || key === 'shift') {
        held.add(key);
        if (!raf) {
          last = performance.now();
          raf = requestAnimationFrame(step);
        }
        e.preventDefault();
      }
    };
    const up = (e: KeyboardEvent) => held.delete(e.key.toLowerCase());
    const blur = () => held.clear();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, [system, resetView]);


  // The library preview only orbits. In Edit, the body can be posed directly.
  const ndc = (event: { clientX: number; clientY: number }) => {
    const rect = viewport.current!.getBoundingClientRect();
    return { x: ((event.clientX - rect.left) / rect.width) * 2 - 1, y: -(((event.clientY - rect.top) / rect.height) * 2 - 1) };
  };
  const lastHover = useRef(0);
  const onPointerDown = (event: React.PointerEvent) => {
    const editor = editing ? system?.poseEditor : null;
    if (!system || (event.target as HTMLElement).closest('button') || !event.isPrimary) return;
    let grabbed = false;
    // Shift-drag selects fabric instead of the underlying joint.
    if (event.button === 0 && event.shiftKey && editing) {
      const { x, y } = ndc(event);
      if (system.grabClothAt(x, y)) {
        pointer.current = { x: event.clientX, y: event.clientY, button: event.button, moved: false, grabbed: false, cloth: true };
        (event.target as Element).setPointerCapture?.(event.pointerId);
        return;
      }
    }
    if (event.button === 0 && editor && !gizmos) {
      const { x, y } = ndc(event);
      grabbed = !!editor.beginGrab(x, y);
      if (grabbed) setHover(null);
    }
    pointer.current = { x: event.clientX, y: event.clientY, button: event.button, moved: false, grabbed };
    (event.target as Element).setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const p = pointer.current;
    const editor = editing ? system?.poseEditor : null;
    if (!system) return;
    if (!p) {
      // Hover: show which body part a press would grab (throttled raycast).
      if (!editor || gizmos) return;
      const now = performance.now();
      if (now - lastHover.current < 120) return;
      lastHover.current = now;
      const { x, y } = ndc(event);
      const info = editor.partAt(x, y);
      editor.setHover(info);
      const rect = viewport.current!.getBoundingClientRect();
      setHover(info ? { label: info.label, x: event.clientX - rect.left, y: event.clientY - rect.top } : null);
      return;
    }
    if (p.cloth) {
      const { x, y } = ndc(event);
      system.dragClothTo(x, y);
      return;
    }
    if (editor?.isDragging) return;
    const dx = event.clientX - p.x;
    const dy = event.clientY - p.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) p.moved = true;
    if (p.grabbed && editor) {
      const { x, y } = ndc(event);
      editor.dragTo(x, y);
      return;
    }
    if (p.button === 1) system.panBy(-dx * system.worldHeight * 0.0016, dy * system.worldHeight * 0.0016);
    else if (p.button === 2 || p.button === 0) system.orbitBy(dx * 0.008, dy * 0.006);
    p.x = event.clientX;
    p.y = event.clientY;
  };
  const onPointerUp = (event: React.PointerEvent) => {
    const p = pointer.current;
    pointer.current = null;
    if (p?.cloth) {
      system?.releaseCloth();
      return;
    }
    const editor = editing ? system?.poseEditor : null;
    if (p?.grabbed) {
      editor?.endGrab();
      return;
    }
    // Precise mode: a click selects a bone or IK handle for the gizmo.
    if (event.type === 'pointercancel' || !p || !editor || !gizmos || p.button !== 0 || p.moved || editor.isDragging) return;
    const { x, y } = ndc(event);
    const handle = editor.pickHandle(x, y);
    if (handle) {
      editor.selectHandle(handle);
      return;
    }
    const bone = editor.pick(x, y);
    if (bone) editor.select(bone);
  };
  const onDoubleClick = (event: React.MouseEvent) => {
    const editor = editing ? system?.poseEditor : null;
    if (!editor) return;
    const { x, y } = ndc(event);
    const info = editor.partAt(x, y);
    if (info) editor.resetBone(info.bone);
  };
  const onWheel = (event: React.WheelEvent) => {
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    system?.zoomBy(Math.max(-180, Math.min(delta, 180)) * system.worldHeight * 0.0005);
  };


  return (
    <div className="studio-stage" data-frame={frame} data-model={characterId} data-editing={editing}>
      <div className="studio-sky" aria-hidden="true" />
      <div
        ref={viewport}
        className="studio-viewport" aria-label="3D preview"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onWheel={onWheel}
        onDoubleClick={onDoubleClick}
        onPointerLeave={() => {
          if (!pointer.current) {
            setHover(null);
            system?.poseEditor?.setHover(null);
          }
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
        {hover && (
          <div
            className="studio-hover"
            style={{ left: hover.x + 14, top: hover.y + 14 }}
          >
            {hover.label}
          </div>
        )}
        {characterId && (
          <MyraaCharacter
            poseView="studio"
            clothInteraction={false}
            key={`${characterId}:${reloadKey}`}
            characterId={characterId}
            activity="idle"
            emotion="idle"
            outputAnalyser={null}
            inputAnalyser={null}
            controlsEnabled={false}
            showControlHint={false}
            onSystem={onSystem}
            onLoadError={onLoadError}
          />
        )}
      </div>

      <div className="studio-stage-heading">
        <div className="studio-identity">
          <h2 title={character?.displayName}>{character?.displayName.replace(/^AIRI · /, '')}</h2>
          <span role="status" data-active={inUse && !!system}>
            {failed ? 'Unavailable' : !system ? 'Loading…' : inUse ? 'In use' : 'Preview'}
          </span>
        </div>
        {!editing && <button type="button" className="studio-primary studio-edit" disabled={!system?.poseEditor} onClick={onEdit}>
          <SlidersHorizontal size={16} /> Edit<span> character</span>
        </button>}
      </div>
      <div className="studio-zoom" role="group" aria-label="Camera controls">
        <button type="button" aria-label="Zoom in" title="Zoom in (Q)" disabled={!system} onClick={() => system?.zoomBy(-system.worldHeight * 0.1)}><Plus size={17} /></button>
        <button type="button" aria-label="Zoom out" title="Zoom out (E)" disabled={!system} onClick={() => system?.zoomBy(system.worldHeight * 0.1)}><Minus size={17} /></button>
        <button type="button" aria-label="Reset camera" title="Reset camera (Home)" disabled={!system} onClick={resetView}><RotateCcw size={15} /></button>
      </div>
      <div className="studio-views" role="group" aria-label="Camera view">
        {frames.map(([id, label, Icon]) => (
          <button key={id} type="button" aria-pressed={frame === id} disabled={!system}
            onClick={() => frame === id ? resetView() : setFrame(id)}><Icon size={16} />{label}</button>
        ))}
        {editing && (
          <label className="studio-detail" data-current={frame in detailViews}>
            {frame in detailViews ? detailViews[frame as keyof typeof detailViews] : 'More'} <ChevronDown size={14} />
            <select value={frame in detailViews ? frame : ''} aria-label="Detail view" disabled={!system}
              onChange={e => setFrame(e.target.value as Frame)}>
              <option value="" disabled>Focus on…</option>
              {Object.entries(detailViews).map(([slot, label]) =>
                <option key={slot} value={slot} disabled={!system?.rig?.humanoid[slot]}>{label}</option>)}
            </select>
          </label>
        )}
      </div>
    </div>
  );
}
