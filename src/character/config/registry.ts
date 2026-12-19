/**
 * Character registry.
 *
 * Built-in characters are compiled in; user characters are imported locally
 * (see character_import/) and fetched from the backend, which serves them
 * from the user's data folder. Both resolve to the same CharacterConfig.
 */
import type { CharacterConfig } from './types';
import type { CharacterProfile } from '@/shared/character/profile';
import { DEFAULT_CHARACTER_ID } from '@/shared/character/default';
import avatarSampleB from './avatarSampleB.json';
import vita from './vita.json';
import { configFromProfile } from './fromProfile';

export { DEFAULT_CHARACTER_ID };

// Keep both rigs available offline, even with an empty import library.
const defaultProfile = vita as unknown as CharacterProfile;
const sampleBProfile = avatarSampleB as unknown as CharacterProfile;
const defaultConfig = configFromProfile(defaultProfile, undefined, `/characters/${DEFAULT_CHARACTER_ID}`);

// A private build may also have a separate, optional character.
const bundled = import.meta.glob<{ evelynConfig: CharacterConfig }>('./characters/evelyn.ts', { eager: true });
const evelynConfig = bundled['./characters/evelyn.ts']?.evelynConfig;
export const PUBLIC_BUILD = import.meta.env.VITE_MYRAA_PUBLIC === '1' || !evelynConfig;

export const CHARACTERS: Record<string, CharacterConfig> = {
  [DEFAULT_CHARACTER_ID]: defaultConfig,
  [sampleBProfile.id]: configFromProfile(sampleBProfile, undefined, `/characters/${sampleBProfile.id}`),
  ...(!PUBLIC_BUILD && evelynConfig ? { [evelynConfig.id]: evelynConfig } : {}),
};

export function getCharacterConfig(id: string = DEFAULT_CHARACTER_ID): CharacterConfig {
  return isBuiltInCharacter(id) ? CHARACTERS[id] : defaultConfig;
}

export function isBuiltInCharacter(id: string): boolean {
  return Object.hasOwn(CHARACTERS, id);
}

export interface CharacterListing {
  id: string;
  displayName: string;
  source: 'built-in' | 'user';
  restrictions?: string[];
  summary?: { supported: number; partial: number; unsupported: number; testsPassed: number; testsFailed: number };
}

export function listCharacters(): Array<{ id: string; displayName: string }> {
  return Object.values(CHARACTERS).map((c) => ({ id: c.id, displayName: c.displayName }));
}

async function readLibrary(signal?: AbortSignal): Promise<CharacterListing[]> {
  const builtIn: CharacterListing[] = Object.values(CHARACTERS).map((c) => ({ id: c.id, displayName: c.displayName, source: 'built-in' }));
  const response = await fetch('/api/characters', { signal });
  if (!response.ok) throw new Error('The character library is unavailable.');
  const users = (await response.json()) as CharacterListing[];
  return [...builtIn, ...users.filter((u) => !isBuiltInCharacter(u.id)).map((u) => ({ id: u.id, displayName: u.displayName, source: 'user' as const, restrictions: u.restrictions, summary: u.summary }))];
}

/** Pickers can still offer built-ins when the local server is unavailable. */
export async function listAllCharacters(): Promise<CharacterListing[]> {
  try {
    return await readLibrary();
  } catch {
    return listCharacters().map(c => ({ ...c, source: 'built-in' }));
  }
}

async function fetchCharacterProfile(id: string, signal?: AbortSignal): Promise<CharacterProfile | null> {
  const response = await fetch(`/api/characters/${encodeURIComponent(id)}`, { signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Character "${id}" is not available (${response.status}).`);
  return (await response.json()) as CharacterProfile;
}

/** Resolve both bundled models locally, including on first run. */
export async function resolveCharacter(id: string | undefined, signal?: AbortSignal): Promise<{ config: CharacterConfig; profile?: CharacterProfile }> {
  const fallback = { config: defaultConfig, profile: defaultProfile };
  if (!id || id === DEFAULT_CHARACTER_ID) return fallback;
  if (id === sampleBProfile.id) return { config: getCharacterConfig(id), profile: sampleBProfile };
  if (isBuiltInCharacter(id)) return { config: getCharacterConfig(id) };
  const profile = await fetchCharacterProfile(id, signal);
  if (!profile) return fallback;
  return { config: configFromProfile(profile, PUBLIC_BUILD ? undefined : evelynConfig), profile };
}
