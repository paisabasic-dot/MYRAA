// Run with node --import tsx tools/import-airi-samples.mjs <AIRI checkout>.
// Add --bundle-b to refresh the built-in B without touching local imports.
import path from 'node:path';
import { loadAllProfiles } from '../character_import/importer.ts';
import { defaultCharactersRoot } from '../character_import/paths.ts';
import { AVATAR_SAMPLE_B_ID } from '../shared/character/default.ts';
import { importVroid } from './import-vroid.mjs';

const bundleB = process.argv.includes('--bundle-b');
const charactersRoot = bundleB ? path.resolve('agent_build/airi-default/characters') : defaultCharactersRoot();
const sources = path.join(path.dirname(charactersRoot), 'airi-samples');
const name = 'AvatarSample_B';
const originalPath = 'packages/stage-ui/src/assets/vrm/models/AvatarSample-B/AvatarSample_B.vrm';
const previous = (await loadAllProfiles(charactersRoot)).find(p => p.source.originalPath === path.join(sources, name));
await importVroid({
  file: path.resolve(process.argv[2], originalPath),
  title: name, name, charactersRoot, sources,
  id: previous?.id,
  displayName: previous?.displayName ?? 'AIRI · Avatar Sample B',
  bundle: bundleB && { id: AVATAR_SAMPLE_B_ID, originalPath, profilePath: 'src/character/config/avatarSampleB.json' },
});
