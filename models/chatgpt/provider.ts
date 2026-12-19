import { CHATGPT_ID, defaultChoice, type ChatGPTChoice, type ChatGPTPreferences } from "../../shared/chatgpt";
import { parseModelJson, validateJson } from "../../shared/jsonSchema";
import { ModelError, type ModelDefinition, type ModelProvider, type ProviderConfig, type ProviderContext,
  type GenerateRequest, type GenerateResponse } from "../types";
import { ChatGPTAccount, PlanError } from "./account";

const choices = (values: unknown, field: "effort" | "id"): ChatGPTChoice[] => {
  const out: ChatGPTChoice[] = [];
  for (const value of Array.isArray(values) ? values : []) {
    const raw = typeof value === "string" ? value : value?.[field];
    const id = field === "id" && raw === "priority" ? "fast" : raw;
    if (typeof id !== "string" || !/^[a-z][a-z0-9_-]{0,36}$/.test(id) || out.some(o => o.id === id)) continue;
    const label = id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1).replaceAll("_", " ");
    out.push({ id, label: String(value?.name || label).slice(0, 42), description: String(value?.description || "").slice(0, 250) });
  }
  return out;
};

/** Only public model metadata is retained. Never expose server prompts, tokens
 * or generic API-key models in the subscription picker. */
export function planCatalogue(payload: any): ModelDefinition[] {
  if (!Array.isArray(payload?.models)) throw new PlanError("INVALID_RESPONSE", "ChatGPT did not return a plan model list.");
  const models: ModelDefinition[] = [];
  for (const m of payload.models) {
    if (m?.visibility !== "list" || typeof m.slug !== "string" || !/^[\w.-]{1,160}$/.test(m.slug)
        || models.some(existing => existing.modelName === m.slug)) continue;
    const efforts = choices(m.supported_reasoning_levels ?? m.supported_reasoning_efforts, "effort");
    const preferred = m.default_reasoning_level ?? m.default_reasoning_effort;
    const defaultEffort = efforts.find(e => e.id === preferred)?.id || efforts[0]?.id || "";
    const tiers = m.service_tiers?.length ? m.service_tiers : m.additional_speed_tiers;
    const speeds = [{ id: "default", label: "Standard", description: "Regular plan usage" },
      ...choices(tiers, "id").filter(t => !["default", "standard", "auto"].includes(t.id))];
    const vision = !Array.isArray(m.input_modalities) || m.input_modalities.includes("image");
    models.push({
      id: CHATGPT_ID + ":" + m.slug, modelName: m.slug, provider: CHATGPT_ID, apiType: "chatgpt-plan",
      displayName: String(m.display_name || m.slug).slice(0, 100), description: String(m.description || "").slice(0, 240),
      enabled: true, locality: "cloud", contextLength: Number(m.context_window) || 0,
      tier: "balanced", cost: { note: "Uses your ChatGPT plan or credits" },
      recommendedTasks: ["planning", "summarization", ...(vision ? ["vision" as const] : [])],
      capabilities: { vision, reasoning: !!efforts.length, structuredOutput: true, tools: false, liveAudio: false,
        embedding: false, streaming: false },
      chatgpt: { efforts, defaultEffort, speeds },
    });
  }
  return models;
}

// Keep the saved UI value "fast" stable across upgrades. The ChatGPT plan
// endpoint requires the catalogue's service_tiers[].id ("priority").
function requestTier(speed: string | undefined) {
  if (!speed || speed === "default") return undefined;
  return speed === "fast" ? "priority" : speed;
}

function reportedTier(value: unknown): GenerateResponse["serviceTier"] {
  if (value === "fast") return "priority";
  if (value === "default" || value === "priority" || value === "ultrafast") return value;
}

function failure(status: number, error: any): PlanError {
  const code = error?.code;
  if (status === 429 || String(code).startsWith("subscription_sharing_usage_")) {
    return new PlanError("RATE_LIMIT", "ChatGPT plan usage is unavailable or at its limit. Open Manage usage in AI models & keys.", { retryable: false });
  }
  if (status === 401 || status === 403 || code === "invalid_token") {
    return new PlanError("AUTH", "Check ChatGPT plan access or reconnect in AI models & keys.", { retryable: false });
  }
  if (status >= 500) return new PlanError("SERVER", "ChatGPT is temporarily unavailable.");
  // Only use predefined messages. Raw provider errors may include prompt data.
  const field = String(error?.param || "");
  const detail = String(error?.detail || error?.message || "");
  if (field === "service_tier" || /\bservice[_ ]tier\b/i.test(detail)) {
    return new PlanError("BAD_REQUEST", "ChatGPT rejected this speed. Choose the standard version of this model or refresh models.", { retryable: false });
  }
  if (field === "reasoning.effort" || /\breasoning[._ ]effort\b/i.test(detail)) {
    return new PlanError("BAD_REQUEST", "ChatGPT rejected this reasoning effort. Choose another effort or refresh models.", { retryable: false });
  }
  return new PlanError("BAD_REQUEST", "ChatGPT could not complete this request. Refresh the model list and check the selected model, effort and speed.", { retryable: false });
}

async function check(response: Response) {
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw failure(response.status, error?.error ?? error);
  }
}

/** A partial streamed plan must never reach the executor. */
export async function completedResponse(res: Response, signal: AbortSignal) {
  if (!res.body) throw new PlanError("INVALID_RESPONSE", "ChatGPT returned no stream.");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", delta = "";
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (done) buffer += "\n\n";
      if (buffer.length + delta.length > 8_000_000) throw new PlanError("INVALID_RESPONSE", "ChatGPT returned too much data.");
      let split;
      while ((split = /\r?\n\r?\n/.exec(buffer))) {
        const lines = buffer.slice(0, split.index).split(/\r?\n/);
        buffer = buffer.slice(split.index + split[0].length);
        const data = lines.filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
        if (!data || data === "[DONE]") continue;
        let event;
        try { event = JSON.parse(data); } catch { throw new PlanError("INVALID_RESPONSE", "ChatGPT sent an invalid event."); }
        if (event.type === "response.output_text.delta") delta += event.delta || "";
        if (event.type === "response.failed" || event.type === "error") {
          throw failure(0, event.response?.error ?? event.error ?? event);
        }
        if (event.type === "response.incomplete") throw new PlanError("INVALID_RESPONSE", "ChatGPT stopped before finishing.");
        if (event.type !== "response.completed") continue;
        signal.throwIfAborted();
        const response = event.response;
        if (!response || response.error || (response.status && response.status !== "completed")) throw failure(0, response?.error);
        const content = (response.output || []).filter((o: any) => o.type === "message").flatMap((o: any) => o.content || []);
        if (content.some((c: any) => c.type === "refusal")) throw new PlanError("SAFETY", "ChatGPT declined this request.");
        const text: string = content.filter((c: any) => c.type === "output_text").map((c: any) => c.text).join("") || delta;
        if (!text.trim()) throw new PlanError("INVALID_RESPONSE", "ChatGPT returned no answer.");
        return { text, usage: response.usage, serviceTier: reportedTier(response.service_tier) };
      }
      if (done) break;
    }
    throw new PlanError("INVALID_RESPONSE", "ChatGPT disconnected before the answer was complete.");
  } finally { await reader.cancel().catch(() => {}); }
}

export class ChatGPTProvider implements ModelProvider {
  readonly config: ProviderConfig = { id: CHATGPT_ID, displayName: "ChatGPT plan", apiType: "chatgpt-plan", enabled: true, locality: "cloud" };
  constructor(readonly account: ChatGPTAccount, private readonly preferences: () => ChatGPTPreferences) {}
  isConfigured() { return this.account.status().connected; }

  async catalogue(signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(15_000);
    const res = await this.account.request("models", signal ? AbortSignal.any([timeout, signal]) : timeout);
    await check(res);
    return planCatalogue(await res.json());
  }

  async generate(model: ModelDefinition, request: GenerateRequest, context: ProviderContext): Promise<GenerateResponse> {
    if (!model.chatgpt || model.apiType !== "chatgpt-plan" || model.id !== CHATGPT_ID + ":" + model.modelName || request.tools?.length) {
      throw new PlanError("BAD_REQUEST", "This task requires a different provider.");
    }
    const start = Date.now();
    const timeout = AbortSignal.timeout(context.timeoutMs || 60_000);
    const signal = context.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
    const pref = this.preferences()[context.role || "brain"];
    const choice = pref?.model === model.id ? pref : defaultChoice(model.id, model.chatgpt);
    const tier = requestTier(model.chatgpt.speeds.find(speed => speed.id === choice.speed)?.id);
    const effort = model.chatgpt.efforts.find(e => e.id === choice.effort)?.id;
    const input = request.messages.map(m => ({
      role: m.role === "model" ? "assistant" : "user",
      content: m.role === "model" ? m.parts.map(p => p.type === "text" ? p.text : "").join("\n")
        : m.parts.map(p => p.type === "text" ? { type: "input_text", text: p.text }
          : { type: "input_image", image_url: "data:" + p.mimeType + ";base64," + p.data }),
    }));
    const body = {
      model: model.modelName, stream: true, store: false, input,
      ...(request.system ? { instructions: request.system } : {}),
      ...(effort ? { reasoning: { effort } } : {}),
      ...(tier ? { service_tier: tier } : {}),
      ...(request.responseSchema ? { text: { format: { type: "json_schema", name: "myraa_output",
        schema: request.responseSchema, strict: false } } } : {}),
    };
    try {
      const res = await this.account.request("responses", signal, body);
      await check(res);
      const { text, usage, serviceTier } = await completedResponse(res, signal);
      let json: unknown;
      if (request.responseSchema) {
        try { json = parseModelJson(text); }
        catch { throw new PlanError("INVALID_RESPONSE", "ChatGPT returned malformed JSON."); }
        if (!validateJson(json, request.responseSchema).valid) {
          throw new PlanError("INVALID_RESPONSE", "ChatGPT returned an incomplete result.");
        }
      }
      return { text, json, serviceTier, toolCalls: [], modelId: model.id, finishReason: "STOP", latencyMs: Date.now() - start,
        usage: { inputTokens: usage?.input_tokens || 0, outputTokens: usage?.output_tokens || 0,
          reasoningTokens: usage?.output_tokens_details?.reasoning_tokens || 0 } };
    } catch (e) {
      if (e instanceof ModelError) throw e;
      if (context.signal?.aborted || !this.isConfigured()) throw new PlanError("CANCELLED", "Cancelled.", { retryable: false });
      if (timeout.aborted) throw new PlanError("TIMEOUT", "ChatGPT timed out.");
      throw new PlanError("NETWORK", "Could not reach ChatGPT.");
    }
  }
}
