/**
 * Saved poses per character. A pose stores local bone rotations keyed by
 * semantic slot when known (portable across characters with a mapped rig)
 * and by raw bone name otherwise.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "../shared/jsonFile";
import { isSeatSelection, type PoseInput, type PoseListing, type SavedPose } from "../shared/character/pose";
export type { SavedPose } from "../shared/character/pose";

export class PoseStore {
  private poses: SavedPose[] = [];
  private active = new Map<string, string>();
  private writing = Promise.resolve();
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "character", "poses.v1.json");
  }

  async initialize(): Promise<void> {
    const stored = await readJsonFile<{ poses: SavedPose[]; active?: Record<string, string> }>(this.file, { poses: [] });
    this.poses = Array.isArray(stored.poses) ? stored.poses.filter(isValid) : [];
    this.active = new Map(Object.entries(stored.active ?? {}));
  }

  list(characterId?: string): PoseListing[] {
    return this.poses
      .filter(pose => !characterId || pose.characterId === characterId || pose.characterId === "*")
      .map(pose => ({ ...pose, active: this.active.get(characterId ?? pose.characterId) === pose.id }));
  }

  current(characterId: string): SavedPose | null {
    const id = this.active.get(characterId);
    return this.poses.find(p => p.id === id && (p.characterId === characterId || p.characterId === "*")) ?? null;
  }

  // Save the library and the selection together so a restart cannot split them.
  private commit(edit: (poses: SavedPose[], active: Map<string, string>) => void): Promise<void> {
    const pending = this.writing.then(async () => {
      const poses = this.poses.slice();
      const active = new Map(this.active);
      edit(poses, active);
      await writeJsonFile(this.file, { poses, active: Object.fromEntries(active) });
      this.poses = poses;
      this.active = active;
    });
    this.writing = pending.catch(() => {});
    return pending;
  }

  async select(characterId: string, id: string | null): Promise<SavedPose | null> {
    if (!/^[a-z0-9_-]{1,64}$/.test(characterId)) throw new Error("Invalid character.");
    await this.commit((poses, active) => {
      if (id === null) active.delete(characterId);
      else {
        if (!poses.some(p => p.id === id && (p.characterId === characterId || p.characterId === "*"))) {
          throw new Error("Pose unavailable for this character.");
        }
        active.set(characterId, id);
      }
    });
    return this.current(characterId);
  }

  async save(input: PoseInput): Promise<SavedPose> {
    if (input.seat != null && !isSeatSelection(input.seat)) throw new Error("Invalid seat, style or side.");
    const now = new Date().toISOString();
    const name = String(input.name || "").trim().slice(0, 60);
    if (!name) throw new Error("Pose name is required.");
    const bones: SavedPose["bones"] = {};
    for (const [key, value] of Object.entries(input.bones || {})) {
      if (Array.isArray(value) && value.length === 4 && value.every((n) => Number.isFinite(n)) && key.length <= 80) {
        const [x, y, z, w] = value.map(Number);
        const length = Math.hypot(x, y, z, w) || 1;
        bones[key] = [x / length, y / length, z / length, w / length];
      }
    }
    if (Object.keys(bones).length > 600) throw new Error("Too many bones in pose.");
    const translations: Record<string, [number, number, number]> = {};
    for (const [key, value] of Object.entries(input.translations || {})) {
      if (Array.isArray(value) && value.length === 3 && value.every((n) => Number.isFinite(n) && Math.abs(n) < 1000) && key.length <= 80) {
        translations[key] = [Number(value[0]), Number(value[1]), Number(value[2])];
      }
    }
    if (!Object.keys(bones).length && !Object.keys(translations).length && !input.seat) throw new Error("Edit a pose before saving it.");
    if (Object.keys(translations).length > 600) throw new Error("Too many translations in pose.");
    const existing = input.id ? this.poses.find((pose) => pose.id === input.id) : undefined;
    if (existing && existing.characterId !== input.characterId) throw new Error("Pose belongs to a different character.");
    const pose: SavedPose = {
      id: existing?.id || randomUUID(),
      name,
      characterId: String(input.characterId || "*").slice(0, 64),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      bones,
      translations: Object.keys(translations).length ? translations : undefined,
      space: input.space === "bind" ? "bind" : undefined,
      rootOffset: Array.isArray(input.rootOffset) && input.rootOffset.length === 3 && input.rootOffset.every(Number.isFinite) ? input.rootOffset : undefined,
      seat: input.seat ?? undefined,
      motion: typeof input.motion === "number" && Number.isFinite(input.motion) ? Math.min(1, Math.max(0, input.motion)) : undefined,
      tags: Array.isArray(input.tags) ? input.tags.map(String).slice(0, 8) : [],
    };
    await this.commit((poses, active) => {
      const index = poses.findIndex(item => item.id === pose.id);
      if (index >= 0) poses[index] = pose;
      else poses.push(pose);
      if (pose.characterId !== "*") active.set(pose.characterId, pose.id);
    });
    return pose;
  }

  async remove(id: string): Promise<boolean> {
    let removed = false;
    await this.commit((poses, active) => {
      const index = poses.findIndex(pose => pose.id === id);
      if (index < 0) return;
      poses.splice(index, 1);
      removed = true;
      for (const [character, selected] of active) {
        if (selected === id) active.delete(character);
      }
    });
    return removed;
  }
}

function isValid(pose: SavedPose): boolean {
  return Boolean(pose && pose.id && pose.name && pose.bones && typeof pose.bones === "object" && (!pose.seat || isSeatSelection(pose.seat)));
}
