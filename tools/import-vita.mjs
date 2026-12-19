// Run with node --import tsx tools/import-vita.mjs <path to vita.vrm>.
import path from 'node:path';
import { VITA_ID } from '../shared/character/default.ts';
import { importVroid } from './import-vroid.mjs';

if (!process.argv[2]) throw new Error('Provide the path to vita.vrm');
const staging = path.resolve('agent_build/vita');
await importVroid({
  file: path.resolve(process.argv[2]),
  title: 'ヴィータ',
  name: 'Vita',
  displayName: 'Vita',
  charactersRoot: path.join(staging, 'characters'),
  sources: path.join(staging, 'sources'),
  bundle: {
    id: VITA_ID,
    originalPath: 'https://handy.moe/3d/files/vita.vrm',
    profilePath: 'src/character/config/vita.json',
  },
});
