import type { ModelDefinition } from "./types";

// Key-backed catalogs can also contain audio, embedding, image generation,
// realtime and fine-tuned endpoints that cannot run the desktop planner.
export function keyModel(provider: string, name: string): ModelDefinition | undefined {
  if (typeof name !== "string" || name.length > 100) return;
  const openAI = provider === "openai";
  if (openAI) {
    if (!/^gpt-(?:4o|4\.1|[56](?:\.\d+)?)(?:-(?:mini|nano|luna|astra|sol|terra))?(?:-\d{4}-\d\d-\d\d)?$/.test(name)) return;
  } else if (provider !== "gemini" || !/^gemini-3(?:\.\d+)?-(?:pro|flash)(?:-lite)?(?:-preview)?$/.test(name)) return;
  const displayName = name.split("-").map(word => word === "gpt" ? "GPT" : word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
  const reasoning = openAI ? /^gpt-[56]/.test(name) : !name.includes("-lite");
  return {
    id: openAI ? "openai:" + name : name, displayName,
    provider, modelName: name, apiType: openAI ? "openai-compatible" : "gemini",
    capabilities: { vision: true, tools: false, structuredOutput: true, reasoning,
      streaming: true, liveAudio: false, embedding: false },
    enabled: true, locality: "cloud", contextLength: 0,
    tier: /lite|mini|nano|luna/.test(name) ? "fast" : "balanced",
    recommendedTasks: ["planning", "vision", "summarization"],
    cost: { note: openAI ? "OpenAI API billing" : "Google AI billing" },
    options: { discovered: true },
  };
}
