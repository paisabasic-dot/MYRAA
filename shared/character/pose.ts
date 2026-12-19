/** Portable pose data and seat choices shared by Studio, chat and local storage. */
export type SeatKind = 'chair' | 'sofa' | 'stool' | 'cushion' | 'edge';
export type SitStyle =
  | 'upright' | 'relaxed' | 'crossed' | 'sideSaddle' | 'dangle' | 'hugKnees' | 'sideFold'
  | 'perch' | 'ankles' | 'leanBack' | 'handsOnKnees';

/** Which styles make physical sense on which seat (first is the default). */
export const STYLES_FOR_SEAT: Record<SeatKind, SitStyle[]> = {
  chair: ['upright', 'relaxed', 'crossed', 'sideSaddle'],
  sofa: ['relaxed', 'crossed', 'sideSaddle', 'upright'],
  stool: ['perch', 'ankles', 'dangle', 'crossed', 'upright'],
  cushion: ['sideFold', 'hugKnees'],
  // Edges (window tops, the taskbar): feminine, knees-together styles first.
  edge: ['perch', 'handsOnKnees', 'ankles', 'leanBack', 'crossed', 'dangle'],
};

export interface SeatSelection {
  seat: SeatKind;
  style: SitStyle;
  side: 1 | -1;
}

export function isSeatSelection(input: unknown): input is SeatSelection {
  if (!input || typeof input !== 'object') return false;
  const { seat, style, side } = input as SeatSelection;
  return typeof seat === 'string' && Object.hasOwn(STYLES_FOR_SEAT, seat) &&
    STYLES_FOR_SEAT[seat].includes(style) && (side === 1 || side === -1);
}

export interface SavedPose {
  id: string;
  name: string;
  characterId: string;
  createdAt: string;
  updatedAt: string;
  /** slot or bone name → quaternion [x, y, z, w] (local, relative to rest). */
  bones: Record<string, [number, number, number, number]>;
  /** Optional root offset in model units. */
  rootOffset?: [number, number, number];
  /** Bone translation offsets (translatable bones such as the centre). */
  translations?: Record<string, [number, number, number]>;
  /** "bind": rotations are relative to the model's bind pose (portable). */
  space?: "bind";
  seat?: SeatSelection;
  /** Weight of natural motion on top of the stored pose. */
  motion?: number;
  tags: string[];
  builtIn?: boolean;
}

export type PoseInput = Omit<SavedPose, 'id' | 'createdAt' | 'updatedAt'> & { id?: string };
export type PoseListing = SavedPose & { active: boolean };
