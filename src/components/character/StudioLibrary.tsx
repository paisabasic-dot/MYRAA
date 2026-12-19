import React, { useEffect, useRef, useState } from 'react';
import { CircleAlert, Check, ChevronLeft, FolderOpen, Loader2, Plus, Search, Upload, X } from 'lucide-react';
import { DEFAULT_CHARACTER_ID, type CharacterListing } from '../../character/config/registry';
import { AVATAR_SAMPLE_B_ID, VITA_ID } from '@/shared/character/default';

const portraits: Record<string, string> = {
  [VITA_ID]: '/characters/vita/portrait.webp',
  [AVATAR_SAMPLE_B_ID]: '/characters/avatarsample-b/portrait.webp',
};

interface LibraryProps {
  characters: CharacterListing[];
  selected?: string;
  active?: string;
  saving: boolean;
  failed: boolean;
  importing: boolean;
  onSelect: (id: string) => void;
  onImport: (source: string) => Promise<boolean>;
  onError: (message: string) => void;
}

export function StudioLibrary({ characters, selected, active, saving, failed, importing, onSelect, onImport, onError }: LibraryProps) {
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState('');
  const selectedButton = useRef<HTMLButtonElement>(null);
  const searchable = characters.length > 4;
  const filter = searchable ? query.trim().toLowerCase() : '';
  const shown = characters.filter(c => c.displayName.toLowerCase().includes(filter));
  const bridge = (window as Window & { myraa?: { pickCharacterSource?: () => Promise<string | null> } }).myraa;
  const busy = importing || saving;

  useEffect(() => {
    selectedButton.current?.scrollIntoView({ block: 'nearest' });
  }, [selected, adding]);

  const submit = async (source: string) => {
    if (busy || !source.trim()) return;
    if (await onImport(source.trim())) {
      setQuery('');
      setPath('');
      setAdding(false);
    }
  };

  const browse = async () => {
    try {
      const picked = await bridge?.pickCharacterSource?.();
      if (picked) {
        setPath(picked);
        await submit(picked);
      }
    } catch (error) {
      onError((error as Error).message);
    }
  };

  if (adding) return (
    <div className="studio-import studio-scroll" onKeyDown={e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) setAdding(false);
      }
    }}>
      <button type="button" className="studio-back" disabled={busy} onClick={() => setAdding(false)}>
        <ChevronLeft size={17} /> Characters
      </button>
      <h2>Import character</h2>
      <p>Choose a PMX file, a ZIP archive or a model folder on this PC.</p>
      {bridge?.pickCharacterSource && (
        <button type="button" className="studio-browse" disabled={busy} onClick={browse}>
          <FolderOpen size={26} /> Browse files
        </button>
      )}
      <form onSubmit={e => { e.preventDefault(); void submit(path); }}>
        <label htmlFor="studio-path">Local model path</label>
        <input id="studio-path" autoFocus value={path} disabled={busy} onChange={e => setPath(e.target.value)}
          placeholder="Paste a file or folder path" />
        <button type="submit" className="studio-primary" disabled={busy || !path.trim()}>
          {importing ? <Loader2 className="animate-spin" size={16} /> : <Upload size={16} />}
          {importing ? 'Importing…' : 'Import character'}
        </button>
      </form>
      <p>Imported models stay on this device.</p>
    </div>
  );

  return (
    <div className="studio-library">
      <div className="studio-library-heading">
        <h2>Characters <span>{characters.length}</span></h2>
        <p>Choose one to use for this session.</p>
        {searchable && (
          <div className="studio-search">
            <Search size={15} />
            <input type="search" aria-label="Search characters" placeholder="Search characters" value={query}
              onChange={e => setQuery(e.target.value)} />
            {query && <button type="button" aria-label="Clear search" onClick={() => setQuery('')}><X size={15} /></button>}
          </div>
        )}
      </div>
      <div className="studio-list studio-scroll" role="group" aria-label="Characters" onKeyDown={e => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const cards = Array.from((e.currentTarget as HTMLDivElement).querySelectorAll('button'));
        const index = cards.indexOf(e.target as HTMLButtonElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? cards.length - 1 : index + (e.key === 'ArrowUp' ? -1 : 1);
        cards[next]?.focus();
      }}>
        {!characters.length && <p role="status">Loading characters…</p>}
        {!!characters.length && !shown.length && <p role="status">No characters found.</p>}
        {shown.map(c => {
          const chosen = selected === c.id;
          const portrait = Object.hasOwn(portraits, c.id) && portraits[c.id];
          return (
            <button type="button" key={c.id} ref={chosen ? selectedButton : undefined}
              className="studio-card" data-model={c.id} aria-pressed={chosen}
              aria-current={active === c.id ? 'true' : undefined} disabled={busy}
              onClick={() => onSelect(c.id)} title={c.displayName}>
              <span className="studio-portrait" aria-hidden="true">
                {portrait ? <img src={portrait} draggable={false} alt="" /> : c.displayName.trim().slice(0, 1).toUpperCase()}
              </span>
              <span className="studio-card-text">
                <strong>{c.id === AVATAR_SAMPLE_B_ID ? 'Avatar Sample B' : c.displayName}</strong>
                <small>{c.id === DEFAULT_CHARACTER_ID ? 'Startup default' : c.id === AVATAR_SAMPLE_B_ID ? 'AIRI · Built in' : c.source === 'built-in' ? 'Built in' : 'Imported'}</small>
              </span>
              {active === c.id ? <span className="studio-check"><Check size={13} strokeWidth={3} /><span className="sr-only">In use</span></span>
                : chosen && (failed ? <CircleAlert aria-label="Retry" size={17} /> : <Loader2 size={17} className="animate-spin" />)}
            </button>
          );
        })}
      </div>
      <div className="studio-library-footer">
        <button type="button" className="studio-secondary" onClick={() => setAdding(true)} disabled={busy}>
          <Plus size={17} /> Import character
        </button>
      </div>
    </div>
  );
}
