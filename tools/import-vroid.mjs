// Convert the uncompressed VRoid 0.x exports used by MYRAA. These have a
// translation-only rest pose and one vertex buffer per mesh.
import { copyFile, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { importCharacter } from '../character_import/importer.ts';

export async function importVroid({ file, title, name, displayName, charactersRoot, sources, id, bundle }) {
  const data = await readFile(file);
  assert.equal(data.toString('ascii', 0, 4), 'glTF');
  const end = 20 + data.readUInt32LE(12);
  const doc = JSON.parse(data.toString('utf8', 20, end));
  const meta = doc.extensions.VRM.meta;
  assert.equal(data.readUInt32LE(8), data.length);
  assert.equal(meta.title, title);
  if (bundle) {
    assert.ok(['VRoid Project', 'VRoidプロジェクト'].includes(meta.author));
    const license = new URL(meta.otherLicenseUrl);
    assert.equal(license.origin, 'https://hub.vroid.com');
    assert.equal(license.searchParams.get('modification'), 'allow');
    assert.equal(license.searchParams.get('redistribution'), 'allow');
    assert.equal(license.searchParams.get('corporate_commercial_use'), 'allow');
    assert.equal(license.searchParams.get('personal_commercial_use'), 'profit');
  }
  for (const node of doc.nodes) {
    assert.ok(!node.matrix);
    if (node.rotation) assert.deepEqual(node.rotation, [0, 0, 0, 1]);
    if (node.scale) assert.deepEqual(node.scale, [1, 1, 1]);
    if (node.mesh != null && node.translation) assert.deepEqual(node.translation, [0, 0, 0]);
  }

  // Some exports place mesh nodes before the root. PMX indices must
  // refer to the compact skeleton, including ancestors of skin joints.
  const parents = doc.nodes.map((_, i) => doc.nodes.findIndex(n => n.children?.includes(i)));
  const skeleton = new Set();
  for (const skin of doc.skins) {
    for (const joint of skin.joints) {
      for (let i = joint; i >= 0 && !skeleton.has(i); i = parents[i]) {
        assert.ok(parents[i] < i);
        skeleton.add(i);
      }
    }
  }
  const bones = [...skeleton].sort((a, b) => a - b);
  const boneIndex = new Map(bones.map((node, i) => [node, i]));
  const view = index => {
    const v = doc.bufferViews[index];
    assert.ok(!v.byteStride && v.buffer === 0);
    const start = end + 8 + (v.byteOffset ?? 0);
    return data.subarray(start, start + v.byteLength);
  };
  const array = index => {
    const a = doc.accessors[index];
    assert.ok(!a.sparse && !a.normalized);
    const v = view(a.bufferView);
    const Type = { 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[a.componentType];
    return new Type(v.buffer, v.byteOffset + (a.byteOffset ?? 0),
      a.count * { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type]);
  };

  // Write PMX 2.0 (UTF-16LE, 32-bit indices). The samples use a shared
  // vertex buffer per mesh and a separate index buffer per material.
  const out = Buffer.alloc(data.length);
  let cursor = 0;
  const byte = n => { cursor = out.writeUInt8(n, cursor); };
  const int = n => { cursor = out.writeInt32LE(n, cursor); };
  const floats = (...values) => {
    for (const n of values) {
      assert.ok(Number.isFinite(n));
      cursor = out.writeFloatLE(n, cursor);
    }
  };
  const text = str => {
    const bytes = Buffer.from(str, 'utf16le');
    int(bytes.length);
    cursor += bytes.copy(out, cursor);
  };
  cursor += out.write('PMX ');
  floats(2);
  [8, 0, 0, 4, 4, 4, 4, 4, 4].forEach(byte);
  [name, name, meta.author, meta.otherLicenseUrl].forEach(text);
  const parts = [];
  const shapes = [];
  let count = 0;
  const countOffset = cursor;
  int(0);
  // VRM 0 faces -Z. Mirror X here, then MYRAA flips Z when reading PMX.
  const vector = (a, i, scale = 12) => floats(-a[i] * scale, a[i+1] * scale, a[i+2] * scale);
  for (const node of doc.nodes.filter(n => n.mesh != null)) {
    const primitives = doc.meshes[node.mesh].primitives;
    const first = primitives[0];
    const joints = doc.skins[node.skin].joints.map(j => boneIndex.get(j));
    // Hair can have dozens of primitives sharing the same material.
    // Emit one contiguous index range per material to reduce draw calls.
    const batches = new Map();
    for (const p of primitives) {
      assert.deepEqual(p.attributes, first.attributes);
      if (!batches.has(p.material)) batches.set(p.material, []);
      batches.get(p.material).push(array(p.indices));
    }
    for (const [material, chunks] of batches) {
      const indices = new Uint32Array(chunks.reduce((sum, c) => sum + c.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        indices.set(chunk, offset);
        offset += chunk.length;
      }
      parts.push({ start: count, indices, material: doc.materials[material] });
    }
    const { POSITION: pos, NORMAL: norm, TEXCOORD_0: uv, JOINTS_0: ids, WEIGHTS_0: weights } =
      Object.fromEntries(Object.entries(first.attributes).map(([key, index]) => [key, array(index)]));
    first.targets?.forEach((target, i) => {
      shapes.push({ start: count, name: first.extras.targetNames[i].replace(/^.*_(?=Fcl_)/, ''), delta: array(target.POSITION) });
    });
    for (let i = 0; i < pos.length / 3; i++) {
      vector(pos, 3*i);
      vector(norm, 3*i, 1);
      floats(uv[2*i], uv[2*i+1]);
      byte(2); // BDEF4
      for (let j = 0; j < 4; j++) int(joints[ids[4*i+j]]);
      floats(...weights.subarray(4*i, 4*i+4));
      floats(1);
      count++;
    }
  }
  out.writeInt32LE(count, countOffset);
  int(parts.reduce((sum, p) => sum + p.indices.length, 0));
  for (const part of parts) for (const index of part.indices) int(part.start + index);

  const dir = path.join(sources, name);
  await mkdir(dir, { recursive: true });
  const texture = m => m.pbrMetallicRoughness.baseColorTexture.index;
  const textures = [...new Set(parts.map(p => texture(p.material)))];
  int(textures.length);
  for (const id of textures) {
    const image = doc.images[doc.textures[id].source];
    assert.equal(image.mimeType, 'image/png');
    const filename = 'texture-' + id + '.png';
    text(filename);
    await writeFile(path.join(dir, filename), view(image.bufferView));
  }
  int(parts.length);
  for (const { material: m, indices } of parts) {
    text(m.name); text(m.name);
    floats(...m.pbrMetallicRoughness.baseColorFactor, 0, 0, 0, 1, 0.5, 0.5, 0.5);
    byte(m.doubleSided ? 0x1f : 0x1e);
    floats(0, 0, 0, 1, 0);
    int(textures.indexOf(texture(m))); int(-1);
    byte(0); byte(1); byte(0); text(''); int(indices.length);
  }

  int(bones.length);
  for (const [index, i] of bones.entries()) {
    const bone = doc.nodes[i];
    const position = [0, 0, 0];
    for (let j = i; j >= 0; j = parents[j]) {
      assert.ok(parents[j] < j);
      doc.nodes[j].translation?.forEach((n, k) => { position[k] += n; });
    }
    // Keep native names for poses, and provide an alias for MYRAA's eye mapper.
    const slot = doc.extensions.VRM.humanoid.humanBones.find(b => b.node === i)?.bone;
    text(bone.name);
    text(slot === 'leftEye' || slot === 'rightEye' ? slot : bone.name);
    vector(position, 0);
    int(boneIndex.get(parents[i]) ?? -1); int(0);
    byte(index <= 1 ? 0x1e : 0x1a); byte(0);
    floats(0, 0.1, 0);
  }
  int(shapes.length);
  for (const shape of shapes) {
    text(shape.name); text(shape.name); byte(4); byte(1);
    const sizeOffset = cursor;
    int(0);
    let size = 0;
    const a = shape.delta;
    for (let i = 0; i < a.length; i += 3) {
      if (!a[i] && !a[i+1] && !a[i+2]) continue;
      int(shape.start + i/3);
      vector(a, i);
      size++;
    }
    out.writeInt32LE(size, sizeOffset);
  }
  // MYRAA derives secondary motion from the skeleton instead of VRM springs.
  int(0); int(0); int(0);
  await writeFile(path.join(dir, 'LICENSE.txt'), JSON.stringify(meta, null, 2));
  await writeFile(path.join(dir, name + '.pmx'), out.subarray(0, cursor));
  const { profile, warnings } = await importCharacter({ source: dir, charactersRoot, id, displayName });
  if (bundle) {
    assert.equal(profile.id, bundle.id);
    assert.equal(profile.model.modelName, name);
    const staged = path.join(charactersRoot, profile.id);
    const dest = path.resolve('public/characters', profile.id);
    await mkdir(path.join(dest, 'textures'), { recursive: true });
    const map = JSON.parse(await readFile(path.join(staged, profile.model.textureMap), 'utf8'));
    for (const asset of [profile.model.file, profile.model.textureMap, ...Object.values(map.textures)]) {
      await copyFile(path.join(staged, asset), path.join(dest, asset));
    }
    await copyFile(path.join(dir, 'LICENSE.txt'), path.join(dest, 'LICENSE.txt'));
    // Avoid machine-specific paths and the importer's keyword guesses for
    // "redistribution=allow". The source metadata was checked above.
    profile.source.originalPath = bundle.originalPath;
    profile.source.restrictions = [];
    profile.importedAt = profile.updatedAt = profile.report.generatedAt = (await stat(file)).mtime.toISOString();
    await writeFile(bundle.profilePath, JSON.stringify(profile, null, 2) + '\n');
  }
  console.log(profile.id, profile.model.vertexCount, 'vertices,', profile.model.morphCount,
    'morphs,', Object.keys(profile.skeleton.humanoid).length, 'humanoid slots', warnings);
}
