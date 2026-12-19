import type { ChatGPTPreferences } from "./chatgpt";

/** An empty optional slot inherits its job's ordinary routing. */
export const extraSlots = ["complex", "screen", "reader", "locator", "backup1", "backup2"] as const;
export const modelSlots = ["brain", "background", ...extraSlots] as const;
export type ModelSlot = typeof modelSlots[number];
export type Effort = "off" | "low" | "medium" | "high";
export type ModelSelection = {
  brain: string;
  background: string;
  live: string;
  fallbackAllowed: boolean;
  offlineLocalFallback: boolean;
  liteMode?: boolean;
  hybridEnabled?: boolean;
  specialistsEnabled?: boolean;
  chatgpt?: ChatGPTPreferences;
  efforts?: Partial<Record<ModelSlot, Effort>>;
} & Partial<Record<typeof extraSlots[number], string>>;

export function effortsFor(model: { provider: string; id: string; capabilities: { reasoning: boolean } } | undefined): Effort[] {
  if (!model?.capabilities.reasoning) return [];
  if (model.provider === "gemini" && model.id.includes("flash")) return ["off", "low", "medium", "high"];
  if (model.provider === "gemini" || model.provider === "openai") return ["low", "medium", "high"];
  return [];
}
