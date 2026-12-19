import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, ChevronLeft, Hand, Layers, PersonStanding, Wind, ClipboardCheck, X, Keyboard, TriangleAlert } from 'lucide-react';
import { StudioLibrary } from './StudioLibrary';
import { StudioViewport } from './StudioViewport';
import './CharacterStudio.css';
import type { CharacterSystem } from '../../character/core/CharacterSystem';
import { DEFAULT_CHARACTER_ID, listAllCharacters, isBuiltInCharacter, type CharacterListing } from '../../character/config/registry';
import type { CharacterProfile } from '@/shared/character/profile';
import { studioApi, physicsFromSettings, type AppSettingsLite } from './studioApi';
import { runCharacterTests } from '../../character/testing/CharacterTests';
import { PosePanel } from './PosePanel';
import { FingerPanel } from './FingerPanel';
import { BonesPanel } from './BonesPanel';
import { PhysicsPanel } from './PhysicsPanel';
import { ReportPanel } from './ReportPanel';

type Tab = 'pose' | 'fingers' | 'bones' | 'physics' | 'report';

export interface CharacterStudioProps {
  initialCharacterId?: string;
  onClose?: () => void;
  /** Called when the user makes a character the active companion. */
  onActiveCharacterChange?: (id: string) => void;
}

/** Re-render on any pose-editor change, throttled to animation frames. */
export function useEditorVersion(system: CharacterSystem | null): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const editor = system?.poseEditor;
    if (!editor) return;
    let raf = 0;
    const unsubscribe = editor.subscribe(() => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setVersion((v) => v + 1);
      });
    });
    return () => {
      unsubscribe();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [system]);
  return version;
}

export const CharacterStudio: React.FC<CharacterStudioProps> = ({ initialCharacterId, onClose, onActiveCharacterChange }) => {
  const [characters, setCharacters] = useState<CharacterListing[]>([]);
  const [characterId, setCharacterId] = useState<string | undefined>();
  const [loadedSystem, setSystem] = useState<CharacterSystem | null>(null);
  const system = loadedSystem?.characterId === characterId ? loadedSystem : null;
  const [profile, setProfile] = useState<CharacterProfile | null>(null);
  const [settings, setSettings] = useState<AppSettingsLite | null>(null);
  const [tab, setTab] = useState<Tab>('pose');
  const [gizmos, setGizmos] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [importing, setImporting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const version = useEditorVersion(editing ? system : null);
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<string | null>(null);
  const firstChoice = useRef(initialCharacterId);
  const busy = importing || saving;

  useEffect(() => {
    const host = dialog.current!;
    host.showModal();
    return () => host.close();
  }, []);

  const refreshList = useCallback(async () => {
    const list = await listAllCharacters();
    setCharacters(list);
    return list;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([listAllCharacters(), studioApi.settings().catch(() => null)]).then(([list, current]) => {
      if (cancelled) return;
      const id = firstChoice.current ?? current?.character.activeCharacterId;
      setSettings(current);
      setCharacters(list);
      setCharacterId(list.find(c => c.id === id)?.id ?? DEFAULT_CHARACTER_ID);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!system || !settings) return;
    system.setPhysicsSettings(physicsFromSettings(settings.physics));
    system.setPhysicsDebug(settings.developer?.physicsDebug ?? false);
  }, [system, settings]);

  useEffect(() => {
    const editor = system?.poseEditor;
    if (!editor) return;
    editor.setEnabled(editing);
    editor.setGizmoAllowed(editing && gizmos);
    if (!editing) editor.setHover(null);
  }, [system, editing, gizmos]);

  // A selection becomes active only once the matching model has loaded.
  // Rapid clicks cancel the previous renderer and replace its pending ID.
  const activate = useCallback(async (id: string) => {
    if (id === settings?.character.activeCharacterId) return;
    setSaving(true);
    try {
      const next = await studioApi.patchSettings({ character: { activeCharacterId: id } });
      if (next.character.activeCharacterId !== id) throw new Error('Could not switch character. Please try again.');
      setSettings(next);
      onActiveCharacterChange?.(id);
    } catch (error) {
      setMessage((error as Error).message);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }, [onActiveCharacterChange, settings]);

  const choose = useCallback((id: string, refresh = false) => {
    if (!id || saving) return;
    setMessage(null);
    setFailed(false);
    // Always queue the last ID, even when a rapid second click returns to
    // the currently rendered model before React has committed the first.
    setCharacterId(id);
    if (id === characterId && system && !refresh && !failed) {
      pending.current = null;
      void activate(id);
      return;
    }
    pending.current = id;
    if (id === characterId && (refresh || failed)) setReloadKey(k => k + 1);
  }, [characterId, system, activate, saving, failed]);

  const loaded = (next: CharacterSystem | null) => {
    setSystem(next);
    if (!next) {
      setProfile(null);
      return;
    }
    if (next.characterId !== characterId) {
      pending.current = null;
      setCharacterId(settings?.character.activeCharacterId ?? next.characterId);
      setMessage('This character is unavailable. Your selection has been kept.');
      void refreshList();
      return;
    }
    setFailed(false);
    setProfile(!isBuiltInCharacter(next.characterId) ? next.profile ?? null : null);
    if (pending.current === next.characterId) {
      pending.current = null;
      void activate(next.characterId);
    }
  };

  const doImport = async (source: string) => {
    setImporting(true);
    setMessage(null);
    try {
      const result = await studioApi.importSource(source);
      await refreshList();
      choose(result.profile.id, true);
      if (result.warnings.length) setMessage(result.warnings.join(' '));
      return true;
    } catch (error) {
      setMessage((error as Error).message);
      return false;
    } finally {
      setImporting(false);
    }
  };

  // Development hook: drive the studio from the console / automated checks.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __studio?: unknown }).__studio = {
      system,
      characterId,
      select: (id: string) => setCharacterId(id),
      runTests: async (record = true) => {
        if (!system) throw new Error('No character loaded');
        const results = await runCharacterTests(system);
        if (record && characterId && !isBuiltInCharacter(characterId)) setProfile(await studioApi.recordTests(characterId, results as Record<string, never>));
        return results;
      },
    };
    return () => { delete (window as unknown as { __studio?: unknown }).__studio; };
  }, [system, characterId]);

  const active = characters.find((c) => c.id === characterId);
  const inUse = settings?.character.activeCharacterId === characterId;
  const tabs: Array<[Tab, string, React.ReactNode]> = [
    ['pose', 'Pose', <PersonStanding key="p" size={14} />],
    ['fingers', 'Fingers', <Hand key="f" size={14} />],
    ['bones', 'Bones', <Layers key="b" size={14} />],
    ['physics', 'Physics', <Wind key="w" size={14} />],
    ['report', 'Report', <ClipboardCheck key="r" size={14} />],
  ];

  const panel = useMemo(() => {
    if (!editing || !characterId) return null;
    if (!system?.poseEditor) return <div className="p-4 text-xs text-slate-500">Loading character…</div>;
    switch (tab) {
      case 'pose':
        return <PosePanel key={characterId} system={system} characterId={characterId} version={version} onBusy={setSaving} />;
      case 'fingers':
        return <FingerPanel system={system} version={version} />;
      case 'bones':
        return <BonesPanel system={system} version={version} />;
      case 'physics':
        return (
          <PhysicsPanel
            system={system}
            profile={profile}
            settings={settings}
            onSettings={setSettings}
            onProfile={(p) => setProfile(p)}
            onReload={() => setReloadKey((k) => k + 1)}
          />
        );
      case 'report':
        return (
          <ReportPanel
            system={system}
            characterId={characterId}
            profile={profile}
            onProfile={(p) => {
              setProfile(p);
              void refreshList();
            }}
            onDeleted={async () => {
              const list = await refreshList();
              setEditing(false);
              choose(list.find(c => c.id === DEFAULT_CHARACTER_ID)?.id ?? list[0]?.id);
            }}
          />
        );
    }
  }, [system, editing, tab, version, profile, settings, characterId, refreshList, choose]);


  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(null), 6500);
    return () => window.clearTimeout(timer);
  }, [message]);

  const exit = () => {
    if (busy) return;
    if (editing) setEditing(false);
    else onClose?.();
  };

  return (
    <dialog ref={dialog} className="character-studio" aria-labelledby="studio-title" onCancel={e => { e.preventDefault(); exit(); }}>
      <header className="studio-header">
        <span className="studio-mark"><Box size={20} strokeWidth={1.8} /></span>
        <h1 id="studio-title">Character Studio</h1>
        <button className="studio-help-button" type="button" popoverTarget="studio-help" aria-label="Studio controls">
          <Keyboard size={17} /><span>Controls</span>
        </button>
        {onClose && <button type="button" onClick={onClose} disabled={busy} className="studio-close" aria-label="Close studio">
          <X size={20} />
        </button>}
        <div popover="auto" id="studio-help" className="studio-help">
          <h2>Studio controls</h2>
          <dl>
            <dt>Rotate</dt><dd>Drag background or WASD</dd>
            <dt>Zoom</dt><dd>Scroll or Q / E</dd>
            <dt>Pan</dt><dd>Middle drag or Z / C / R / F</dd>
            <dt>Reset view</dt><dd>Home</dd>
          </dl>
          <p>Choose Edit to pose the model. Drag a body part to move it or double-click to reset it.</p>
        </div>
      </header>
      <div className="studio-workspace" data-editing={editing}>
        <aside className="studio-sidebar" aria-label={editing ? 'Character editor' : 'Character library'}>
          <div hidden={editing} className="studio-library-host">
            <StudioLibrary characters={characters} selected={characterId} active={settings?.character.activeCharacterId}
              saving={saving || !characters.length} failed={failed} importing={importing} onSelect={choose} onImport={doImport} onError={setMessage} />
          </div>
          {editing && <>
            <div className="studio-editor-heading">
              <button type="button" className="studio-back" onClick={() => setEditing(false)}><ChevronLeft size={17} /> Characters</button>
              <label title="Show rotation and movement handles">
                <input type="checkbox" checked={gizmos} onChange={e => setGizmos(e.target.checked)} /> Show handles
              </label>
            </div>
            <nav className="studio-tabs" aria-label="Editing tools">
              {tabs.map(([id, label, icon]) => (
                <button key={id} type="button" onClick={() => setTab(id)} aria-pressed={tab === id}>
                  {icon}{label}
                </button>
              ))}
            </nav>
            <div className="studio-tools studio-scroll" key={tab} role="region" aria-label={tab + ' tools'}>{panel}</div>
          </>}
        </aside>

        <StudioViewport character={active} system={system} editing={editing} gizmos={gizmos}
          inUse={inUse} failed={failed} reloadKey={reloadKey} onSystem={loaded}
          onLoadError={() => setFailed(true)}
          onEdit={() => { setTab('pose'); setEditing(true); }} />
      </div>
      {message && (
        <div className="studio-message" role="alert">
          <TriangleAlert size={18} /><span>{message}</span>
          <button type="button" aria-label="Dismiss message" onClick={() => setMessage(null)}><X size={16} /></button>
        </div>
      )}
    </dialog>
  );
};

export default CharacterStudio;
