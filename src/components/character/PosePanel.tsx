/** Pose tab: ownership, gizmo tools, IK handles, selected bone, whole-pose ops. */
import React, { useEffect, useState } from 'react';
import type { CharacterSystem } from '../../character/core/CharacterSystem';
import type { IkHandleId, LimbGroup, PoseOwnership } from '../../character/editor/PoseEditor';
import { Check, Trash2 } from 'lucide-react';
import { notifyChatPose } from '../../lib/chatPose';
import { isSeatSelection, type SavedPose } from '../../../shared/character/pose';
import { Btn, Section, Segmented, Slider } from './ui';
import { studioApi, type SavedPoseRecord } from './studioApi';
import { SEAT_LABEL, STYLE_LABEL, STYLES_FOR_SEAT, type SeatKind, type SitStyle } from '../../character/scene/Seating';

const SEATS = Object.keys(SEAT_LABEL) as SeatKind[];

/** Sit on a real seat: pick the seat, then a style that suits it. */
const SeatSection: React.FC<{ system: CharacterSystem; onStand: () => void; busy: boolean }> = ({ system, onStand, busy }) => {
  const active = system.seat;
  const side = active?.side ?? 1;
  const seat = active?.seat ?? 'chair';
  const sit = (kind: SeatKind, style: SitStyle, direction = side) => {
    system.sit({ seat: kind, style, side: direction });
  };
  return (
    <Section title="Seating" right={<Btn disabled={!active || busy} onClick={onStand}>Stand up</Btn>}>
      <div className="flex flex-wrap gap-1.5">
        {SEATS.map(kind => (
          <Btn key={kind} active={active?.seat === kind} onClick={() => sit(kind, STYLES_FOR_SEAT[kind][0])}>
            {SEAT_LABEL[kind]}
          </Btn>
        ))}
      </div>
      {active && (
        <>
          <div className="mb-2 mt-3 text-xs text-slate-400">Sitting style</div>
          <div className="flex flex-wrap gap-1.5">
            {STYLES_FOR_SEAT[seat].map(style => (
              <Btn key={style} active={active.style === style} onClick={() => sit(seat, style)}>
                {STYLE_LABEL[style]}
              </Btn>
            ))}
          </div>
          <div className="mt-3 flex items-center gap-1.5">
            <span className="mr-auto text-xs text-slate-400">Pose side</span>
            <Btn active={side === 1} onClick={() => sit(seat, active.style, 1)}>Left</Btn>
            <Btn active={side === -1} onClick={() => sit(seat, active.style, -1)}>Right</Btn>
          </div>
        </>
      )}
    </Section>
  );
};

const HANDLES: Array<[IkHandleId, string]> = [
  ['LEFT_HAND', 'L hand'],
  ['RIGHT_HAND', 'R hand'],
  ['LEFT_FOOT', 'L foot'],
  ['RIGHT_FOOT', 'R foot'],
  ['LOOK', 'Head look'],
];

const LIMBS: Array<[LimbGroup, string]> = [
  ['leftArm', 'Left arm'],
  ['rightArm', 'Right arm'],
  ['leftHand', 'Left hand'],
  ['rightHand', 'Right hand'],
  ['leftLeg', 'Left leg'],
  ['rightLeg', 'Right leg'],
  ['torso', 'Torso'],
  ['head', 'Head & neck'],
];

export const PosePanel: React.FC<{ system: CharacterSystem; characterId: string; version: number; onBusy: (busy: boolean) => void }> = ({ system, characterId, version, onBusy }) => {
  const editor = system.poseEditor!;
  const [gizmo, setGizmo] = useState<'rotate' | 'translate'>('rotate');
  const [space, setSpace] = useState<'local' | 'world'>('local');
  const [poses, setPoses] = useState<SavedPoseRecord[]>([]);
  const [poseName, setPoseName] = useState('');
  const [blendA, setBlendA] = useState<string>('');
  const [blendB, setBlendB] = useState<string>('');
  const [blendT, setBlendT] = useState(0.5);
  const [note, setNote] = useState<string | null>(null);
  void version;

  const [busy, setBusy] = useState(false);
  const active = poses.find(p => p.active);
  const seat = system.seat;
  const suggested = seat ? `${SEAT_LABEL[seat.seat]} · ${STYLE_LABEL[seat.style]}` : 'Pose name';

  useEffect(() => {
    let current = true;
    studioApi.poses(characterId).then(list => { if (current) setPoses(list); })
      .catch(error => { if (current) setNote(error.message); });
    return () => { current = false; };
  }, [characterId]);

  const selected = editor.selection;
  const entry = selected ? editor.entry(selected) : undefined;
  const euler = selected ? editor.getBoneEuler(selected) : [0, 0, 0];
  const translation = selected ? editor.getBoneTranslation(selected) : [0, 0, 0];

  const change = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    onBusy(true);
    setNote(null);
    try {
      await operation();
      setPoses(await studioApi.poses(characterId));
    } catch (error) {
      setNote((error as Error).message);
    } finally {
      setBusy(false);
      onBusy(false);
    }
  };

  const capture = () => ({
    ...editor.capture(true),
    seat: system.seat ?? undefined,
    motion: editor.ownership === 'USER' ? 0 : editor.blendAmount,
  });

  const save = () => {
    const name = poseName.trim() || (seat ? suggested : '');
    if (!name || busy) return;
    const data = capture();
    if (!data.seat && !Object.keys(data.bones).length && !Object.keys(data.translations ?? {}).length) {
      setNote('Choose a seat or edit a pose before saving.');
      return;
    }
    void change(async () => {
      const saved = await studioApi.savePose({ name, characterId, ...data, tags: [] });
      notifyChatPose(characterId, saved);
      setPoseName('');
      setNote(`Saved “${saved.name}” to chat.`);
    });
  };

  const select = (id: string | null) => change(async () => {
    const { pose } = await studioApi.selectPose(characterId, id);
    system.restorePose(pose);
    notifyChatPose(characterId, pose);
    setNote(pose ? `Using “${pose.name}” in chat.` : 'Chat is back to the standing pose.');
  });

  const remove = (record: SavedPoseRecord) => change(async () => {
    const result = await studioApi.deletePose(record.id);
    if (!result.ok) throw new Error('This pose is no longer available.');
    if (record.active) {
      system.restorePose(null);
      notifyChatPose(characterId, null);
    }
    if (blendA === record.id) setBlendA('');
    if (blendB === record.id) setBlendB('');
    setNote(`Removed “${record.name}”.`);
  });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(capture()));
      setNote('Copied the pose and seat.');
    } catch {
      setNote('Could not copy the pose. Check clipboard access.');
    }
  };
  const paste = async () => {
    try {
      const data = JSON.parse(await navigator.clipboard.readText()) as SavedPose;
      if (!data?.bones || typeof data.bones !== 'object' || (data.seat && !isSeatSelection(data.seat))) throw new Error();
      system.restorePose(data);
      setNote('Pasted the pose. Save to use it in chat.');
    } catch {
      setNote('Clipboard does not contain a valid pose.');
    }
  };

  return (
    <div>
      <Section title="Pose mode">
        <Segmented<PoseOwnership>
          value={editor.ownership}
          onChange={(m) => m === 'AI' && system.seat ? void select(null) : editor.setOwnership(m)}
          options={[
            ['AI', 'AI'],
            ['USER', 'Manual'],
            ['BLENDED', 'Blended'],
          ]}
        />
        {editor.ownership === 'BLENDED' && (
          <Slider label="AI motion" value={Math.round(editor.blendAmount * 100)} min={0} max={100} unit="%" onChange={(v) => (editor.blendAmount = v / 100)} />
        )}
        <p className="mt-2 text-slate-400">
          {editor.ownership === 'AI' ? 'Drag a body part to start posing. Double-click it to reset.'
            : editor.ownership === 'USER' ? 'Your pose stays in place. Choose AI to resume automatic motion.'
            : 'Adjust how much motion MYRAA adds to your pose.'}
        </p>
      </Section>

      <SeatSection system={system} onStand={() => void select(null)} busy={busy} />

      <Section title="Chat pose" right={<Btn disabled={busy} onClick={() => void select(null)}>Reset pose</Btn>}>
        <div className="studio-pose-save">
          <input value={poseName} maxLength={60} disabled={busy} onChange={e => setPoseName(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) save(); }}
            aria-label="Pose name" placeholder={suggested} className="border border-white/10 px-2 outline-none" />
          <Btn tone="accent" onClick={save} disabled={busy || (!seat && !poseName.trim())}>Save to chat</Btn>
        </div>
        <p className="studio-pose-note" role="status">{note || (active ? `In chat · ${active.name}` : 'Save a pose to see it in chat.')}</p>
      </Section>

      <details className="border-b border-white/5">
        <summary className="cursor-pointer px-4 py-3 text-[10px] font-semibold uppercase tracking-[0.18em] text-slate-500 hover:text-slate-300">Joint controls</summary>
      <Section title="Tools">
        <div className="flex gap-2">
          <Segmented value={gizmo} onChange={(v) => { setGizmo(v); editor.setGizmoMode(v); }} options={[['rotate', 'Rotate'], ['translate', 'Move']]} />
          <Segmented value={space} onChange={(v) => { setSpace(v); editor.setGizmoSpace(v); }} options={[['local', 'Local'], ['world', 'World']]} />
        </div>
        <div className="mt-2 text-[10px] uppercase tracking-wider text-slate-500">Move a limb</div>
        <div className="mt-1 flex flex-wrap gap-1">
          {HANDLES.filter(([id]) => editor.availableHandles.includes(id)).map(([id, label]) => (
            <Btn key={id} active={editor.handle === id} onClick={() => editor.selectHandle(editor.handle === id ? null : id)}>
              {label}
            </Btn>
          ))}
        </div>
        {editor.lastIk && editor.handle && editor.handle !== 'LOOK' && (
          <div className="mt-1 text-[10px] text-slate-500">
            {editor.lastIk.reached ? 'Target reached' : 'Out of reach — limb fully extended'} · bend {editor.lastIk.bendDeg.toFixed(0)}°
          </div>
        )}
      </Section>

      <Section
        title="Selected bone"
        right={selected && <Btn onClick={() => editor.select(null)}>Deselect</Btn>}
      >
        {!selected || !entry ? (
          <p className="text-[11px] text-slate-500">Choose a bone in the Bones tab or turn on Show handles and click the model.</p>
        ) : (
          <div>
            <div className="text-sm">{entry.name}</div>
            <div className="mb-2 text-[10px] text-slate-500">
              {entry.englishName && `${entry.englishName} · `}
              {entry.slot ?? entry.category} · {entry.drivenBy === 'physics' ? 'physics-driven (held while dragging)' : entry.drivenBy === 'grant' ? 'follows another bone' : 'animated'}
            </div>
            {entry.rotatable ? (
              (['X', 'Y', 'Z'] as const).map((axis, i) => (
                <Slider
                  key={axis}
                  label={`Rotate ${axis}`}
                  value={euler[i]}
                  min={-180}
                  max={180}
                  step={0.5}
                  unit="°"
                  onChange={(v) => {
                    const next = [...euler] as [number, number, number];
                    next[i] = v;
                    editor.setBoneEuler(selected, next);
                  }}
                />
              ))
            ) : (
              <p className="text-[11px] text-slate-500">This bone is not rotatable in the source rig.</p>
            )}
            {entry.translatable &&
              (['X', 'Y', 'Z'] as const).map((axis, i) => (
                <Slider
                  key={`t${axis}`}
                  label={`Move ${axis}`}
                  value={translation[i]}
                  min={-10}
                  max={10}
                  step={0.01}
                  onChange={(v) => {
                    const next = [...translation] as [number, number, number];
                    next[i] = v;
                    editor.setBoneTranslation(selected, next);
                  }}
                />
              ))}
            <div className="mt-2 flex gap-1">
              <Btn onClick={() => editor.resetBone(selected)}>Reset bone</Btn>
            </div>
          </div>
        )}
      </Section>

      </details>

      <details className="border-b border-white/5">
        <summary className="cursor-pointer px-4 py-3">Reset & mirror</summary>
      <Section title="Body parts">
        <div className="flex flex-wrap gap-1">
          {LIMBS.map(([id, label]) => (
            <Btn key={id} onClick={() => editor.resetLimb(id)}>
              Reset {label.toLowerCase()}
            </Btn>
          ))}
          <Btn tone="danger" onClick={() => system.restorePose(null)}>
            Reset body
          </Btn>
        </div>
        <div className="mt-2 flex gap-1">
          <Btn onClick={() => editor.mirror('leftToRight')}>Mirror L → R</Btn>
          <Btn onClick={() => editor.mirror('rightToLeft')}>Mirror R → L</Btn>
          <Btn onClick={() => editor.mirror('flip')}>Flip</Btn>
        </div>
      </Section>

      </details>

      <Section title="Saved poses" right={<div className="flex gap-1">
        <Btn onClick={copy}>Copy</Btn><Btn onClick={paste}>Paste</Btn>
      </div>}>
        <div className="space-y-1.5">
          {poses.length === 0 && <p className="text-slate-500">No saved poses for this character yet.</p>}
          {poses.map(p => (
            <div key={p.id} className="studio-saved-pose" data-active={p.active}>
              <span title={p.name}>{p.name}</span>
              <Btn disabled={busy} active={p.active} onClick={() => void select(p.id)}
                aria-label={p.active ? `Reload ${p.name}` : `Use ${p.name} in chat`}>
                {p.active ? <><Check size={13} /> In chat</> : 'Use in chat'}
              </Btn>
              <Btn tone="danger" disabled={busy} aria-label={`Delete ${p.name}`} onClick={() => void remove(p)}>
                <Trash2 size={14} />
              </Btn>
            </div>
          ))}
        </div>
        {poses.length >= 2 && (
          <div className="mt-2 space-y-1">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">Blend two poses</div>
            <div className="flex gap-1">
              {[blendA, blendB].map((value, i) => (
                <select
                  key={i}
                  value={value}
                  onChange={(e) => (i === 0 ? setBlendA(e.target.value) : setBlendB(e.target.value))}
                  className="flex-1 rounded border border-white/10 bg-slate-900 px-1 py-1 text-[11px]"
                >
                  <option value="">{i === 0 ? 'Pose A' : 'Pose B'}</option>
                  {poses.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              ))}
            </div>
            <Slider
              label="A ↔ B"
              value={Math.round(blendT * 100)}
              min={0}
              max={100}
              unit="%"
              disabled={!blendA || !blendB}
              onChange={(v) => {
                setBlendT(v / 100);
                const a = poses.find((p) => p.id === blendA);
                const b = poses.find((p) => p.id === blendB);
                if (a && b) {
                  const base = v < 50 ? a : b;
                  if (system.seat?.seat !== base.seat?.seat || system.seat?.style !== base.seat?.style ||
                    system.seat?.side !== base.seat?.side) system.restorePose(base);
                  editor.blend(a, b, v / 100);
                }
              }}
            />
          </div>
        )}
      </Section>
    </div>
  );
};
