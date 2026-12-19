/** The only ChatGPT account and model metadata that crosses into the UI. */
import type { ModelSlot } from "./modelSlots";
export type ChatGPTRole = ModelSlot;
export interface ChatGPTChoice { id: string; label: string; description: string }
export interface ChatGPTControls {
  efforts: ChatGPTChoice[];
  defaultEffort: string;
  speeds: ChatGPTChoice[];
}
export interface ChatGPTPreference { model: string; effort: string; speed: string }
export type ChatGPTPreferences = Partial<Record<ChatGPTRole, ChatGPTPreference>>;
export interface ChatGPTStatus {
  connected: boolean;
  waiting: boolean;
  completing?: boolean;
  canReconnect: boolean;
  accounts: { key: string; label: string }[];
  email?: string;
  error?: string;
  welcome: boolean;
}
export type ChatGPTAction = "login" | "reopen" | "cancel" | "logout" | "forget" | "dismiss" | "usage";
export const CHATGPT_ID = "chatgpt";
export function defaultChoice(model: string, controls: ChatGPTControls): ChatGPTPreference {
  return { model, effort: controls.defaultEffort, speed: "default" };
}
