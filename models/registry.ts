/**
 * Model registry: configuration-driven list of providers and models.
 *
 * Built-in defaults are merged with `<data>/models/models.json`, which may add
 * new providers/models or override fields of existing ones by ID. Provider
 * adapters are created from `apiType`; nothing else in MYRAA branches on a
 * provider or model name.
 */
import path from "node:path";
import { CHATGPT_ID, defaultChoice, type ChatGPTPreferences } from "../shared/chatgpt";
import { ChatGPTAccount, type AccountIO } from "./chatgpt/account";
import { ChatGPTProvider } from "./chatgpt/provider";
import { readJsonFile, writeJsonFile } from "../shared/jsonFile";
import { DEFAULT_MODELS, DEFAULT_PROVIDERS } from "./defaults";
import { keyModel } from "./keyModels";
import { effortsFor, modelSlots, type ModelSelection } from "../shared/modelSlots";
import { AnthropicCompatibleProvider } from "./providers/anthropicCompatible";
import { GeminiProvider } from "./providers/gemini/client";
import { OpenAICompatibleProvider } from "./providers/openaiCompatible";
import type { ModelDefinition, ModelProvider, ModelTask, ProviderConfig } from "./types";

export type ModelAvailability = "available" | "unverified" | "unavailable" | "not_configured" | "disabled";

export type { ModelSelection } from "../shared/modelSlots";
interface UserModelFile {
  providers?: Array<Partial<ProviderConfig> & { id: string }>;
  models?: Array<Partial<ModelDefinition> & { id: string }>;
}

export const DEFAULT_SELECTION: ModelSelection = {
  brain: "gemini-3.5-flash",
  live: "gemini-3.1-flash-live-preview",
  background: "auto",
  fallbackAllowed: true,
  offlineLocalFallback: true,
};

export class ModelRegistry {
  private providers = new Map<string, ProviderConfig>();
  private models = new Map<string, ModelDefinition>();
  private adapters = new Map<string, ModelProvider>();
  private available = new Map<string, Set<string>>();
  private availabilityError = new Map<string, string>();
  private selection: ModelSelection = { ...DEFAULT_SELECTION };
  private readonly listeners = new Set<(selection: ModelSelection) => void>();
  private readonly userFile: string;
  private readonly selectionFile: string;
  private readonly planFile: string;
  private readonly plan?: ChatGPTProvider;
  private planRevision = 0;
  readonly account?: ChatGPTAccount;

  constructor(private readonly dataDir: string, private readonly getSecret: (name: string) => string | undefined, accountIO?: AccountIO) {
    this.userFile = path.join(dataDir, "models", "models.json");
    this.selectionFile = path.join(dataDir, "models", "selection.json");
    this.planFile = path.join(dataDir, "models", "chatgpt-catalogue.json");
    if (accountIO) {
      this.account = new ChatGPTAccount(accountIO);
      this.plan = new ChatGPTProvider(this.account, () => this.selection.chatgpt || {});
      this.account.onChange = () => this.refreshPlan();
    }
  }

  async initialize(legacyEnv: NodeJS.ProcessEnv = process.env): Promise<void> {
    const user = await readJsonFile<UserModelFile>(this.userFile, {});
    this.providers = new Map(DEFAULT_PROVIDERS.map((provider) => [provider.id, { ...provider }]));
    // Desktop exposes API keys separately from ChatGPT plan sign-in.
    if (this.account) this.providers.get("openai")!.enabled = true;
    for (const override of user.providers || []) {
      if (!override?.id || override.id === CHATGPT_ID || override.secretName?.startsWith("oauth:") || override.apiType === "chatgpt-plan") continue;
      const base = this.providers.get(override.id);
      this.providers.set(override.id, { ...(base || { apiType: "openai-compatible", displayName: override.id, enabled: true, locality: "cloud" }), ...override } as ProviderConfig);
    }
    this.models = new Map(DEFAULT_MODELS.map((model) => [model.id, structuredClone(model)]));
    for (const override of user.models || []) {
      if (!override?.id || override.id.startsWith("chatgpt:") || override.provider === CHATGPT_ID || override.apiType === "chatgpt-plan" || override.chatgpt) continue;
      const base = this.models.get(override.id);
      const merged = { ...(base || {}), ...override, capabilities: { ...(base?.capabilities || {}), ...(override.capabilities || {}) } } as ModelDefinition;
      if (!merged.provider || !merged.modelName || !merged.apiType) continue;
      merged.recommendedTasks = merged.recommendedTasks || [];
      merged.enabled = merged.enabled !== false;
      this.models.set(merged.id, merged);
    }
    this.adapters.clear();
    for (const provider of this.providers.values()) this.adapters.set(provider.id, this.createAdapter(provider));
    if (this.plan) {
      this.registerAdapter(CHATGPT_ID, this.plan);
      if (this.plan.isConfigured()) {
        const cached = await readJsonFile<ModelDefinition[]>(this.planFile, []);
        for (const model of cached) {
          if (model.provider === CHATGPT_ID && model.apiType === "chatgpt-plan"
            && model.id === "chatgpt:" + model.modelName && model.chatgpt) this.models.set(model.id, model);
        }
      }
    }

    const storedSelection = await readJsonFile<Partial<ModelSelection> | null>(this.selectionFile, null);
    if (storedSelection) {
      this.selection = { ...DEFAULT_SELECTION, ...storedSelection };
    } else {
      // Migrate the previous env-based route so an existing setup keeps its model.
      const legacy = (legacyEnv.MYRAA_REASONING_MODEL || "").split(",")[0]?.trim();
      if (legacy && this.models.has(legacy)) this.selection.brain = legacy;
      const legacyLive = (legacyEnv.MYRAA_SPEECH_MODEL || "").split(",")[0]?.trim();
      if (legacyLive && this.models.get(legacyLive)?.capabilities.liveAudio) this.selection.live = legacyLive;
    }
    // Retain a previously selected key model while the fresh list is loading.
    for (const slot of modelSlots) {
      const id = this.selection[slot];
      if (!id || this.models.has(id)) continue;
      const candidate = id.startsWith("openai:") ? keyModel("openai", id.substring(7)) : keyModel("gemini", id);
      if (candidate && this.adapters.get(candidate.provider)?.isConfigured()) this.models.set(id, candidate);
    }
    if (this.selection.brain !== "auto" && !this.models.has(this.selection.brain)) this.selection.brain = DEFAULT_SELECTION.brain;
    if (!this.models.get(this.selection.live)?.capabilities.liveAudio) this.selection.live = DEFAULT_SELECTION.live;
    if (this.selection.background !== "auto" && !this.models.has(this.selection.background)) this.selection.background = "auto";
    this.validatePreferences(this.selection, false);
  }

  private createAdapter(provider: ProviderConfig): ModelProvider {
    const key = () => (provider.secretName ? this.getSecret(provider.secretName) : undefined);
    switch (provider.apiType) {
      case "gemini": return new GeminiProvider(provider, key);
      case "anthropic-compatible": return new AnthropicCompatibleProvider(provider, key);
      case "openai-compatible":
      default:
        return new OpenAICompatibleProvider(provider, key);
    }
  }

  /** Register an adapter directly (tests, or custom in-process providers). */
  registerAdapter(providerId: string, adapter: ModelProvider): void {
    this.adapters.set(providerId, adapter);
    if (!this.providers.has(providerId)) this.providers.set(providerId, adapter.config);
  }

  /** Add or replace a model definition at runtime (persist with saveUserModel). */
  upsertModel(model: ModelDefinition): void {
    this.models.set(model.id, model);
  }

  async saveUserModel(model: Partial<ModelDefinition> & { id: string }): Promise<void> {
    if (model.id.startsWith("chatgpt:") || model.provider === CHATGPT_ID || model.apiType === "chatgpt-plan" || model.chatgpt) {
      throw new Error("Use the connected ChatGPT account to load plan models.");
    }
    const user = await readJsonFile<UserModelFile>(this.userFile, {});
    const models = (user.models || []).filter((item) => item.id !== model.id);
    models.push(model);
    await writeJsonFile(this.userFile, { ...user, models });
    await this.initialize();
  }

  getModel(id: string): ModelDefinition | undefined {
    return this.models.get(id);
  }

  getProviderConfig(id: string): ProviderConfig | undefined {
    return this.providers.get(id);
  }

  adapterFor(model: ModelDefinition): ModelProvider | undefined {
    return this.adapters.get(model.provider);
  }

  allModels(): ModelDefinition[] {
    return [...this.models.values()];
  }

  availability(model: ModelDefinition): ModelAvailability {
    const provider = this.providers.get(model.provider);
    if (!model.enabled || !provider?.enabled) return "disabled";
    const adapter = this.adapters.get(model.provider);
    if (!adapter?.isConfigured()) return "not_configured";
    const names = this.available.get(model.provider);
    if (!names) return "unverified";
    return names.has(model.modelName) ? "available" : "unavailable";
  }

  /** Never replace a working OpenAI key with an unverified one. */
  async verifyOpenAIKey(key: string) {
    const provider = this.providers.get("openai");
    if (provider?.baseUrl !== "https://api.openai.com/v1" || provider.apiType !== "openai-compatible") return;
    const adapter = new OpenAICompatibleProvider(provider, () => key);
    try {
      await adapter.listModels({ timeoutMs: 12_000 });
    } catch {
      throw new Error("OpenAI could not verify this API key. Check the key and your connection.");
    }
  }

  /** Query each configured provider's model list (bounded, best-effort). */
  async refreshAvailability(signal?: AbortSignal): Promise<void> {
    await Promise.all([...this.providers.values()].filter((provider) => provider.enabled).map(async (provider) => {
      if (provider.id === CHATGPT_ID) {
        if (this.plan?.isConfigured()) await this.refreshPlan(signal);
        return;
      }
      const adapter = this.adapters.get(provider.id);
      if (!adapter?.isConfigured() || !adapter.listModels) return;
      try {
        const names = await adapter.listModels({ signal, timeoutMs: 12_000 });
        if (provider.apiType === "gemini" || (provider.id === "openai" && provider.baseUrl === "https://api.openai.com/v1")) {
          for (const name of names) {
            const row = keyModel(provider.id, name);
            if (row && !this.models.has(row.id)) this.models.set(row.id, row);
          }
        }
        this.available.set(provider.id, new Set(names));
        this.availabilityError.delete(provider.id);
      } catch (error) {
        this.availabilityError.set(provider.id, error instanceof Error ? error.message : String(error));
      }
    }));
  }

  private async refreshPlan(signal?: AbortSignal) {
    if (!this.plan) return;
    const revision = ++this.planRevision;
    const connected = this.plan.isConfigured();
    try {
      const rows = connected ? await this.plan.catalogue(signal) : [];
      if (revision !== this.planRevision || connected !== this.plan.isConfigured()) return;
      const before = this.allModels().filter(m => m.provider === CHATGPT_ID);
      for (const m of before) this.models.delete(m.id);
      for (const m of rows) this.models.set(m.id, m);
      this.available.set(CHATGPT_ID, new Set(rows.map(m => m.modelName)));
      this.availabilityError.delete(CHATGPT_ID);
      if (connected && !rows.length) this.availabilityError.set(CHATGPT_ID, "This account returned no eligible models.");
      const next = this.getSelection();
      for (const role of modelSlots) {
        const id = next[role];
        if (id?.startsWith("chatgpt:") && !this.models.has(id)) next[role] = DEFAULT_SELECTION[role] ?? "";
      }
      this.validatePreferences(next, false);
      if (JSON.stringify(next) !== JSON.stringify(this.selection)) await this.setSelection(next);
      if (!connected || JSON.stringify(before) !== JSON.stringify(rows)) await writeJsonFile(this.planFile, rows);
    } catch (error) {
      if (revision === this.planRevision) this.availabilityError.set(CHATGPT_ID,
        error instanceof Error && error.name === "ModelError" ? error.message : "Could not load ChatGPT models. Check your connection and retry.");
    }
  }

  private validatePreferences(selection: ModelSelection, strict: boolean) {
    const clean: ChatGPTPreferences = {};
    const efforts: NonNullable<ModelSelection["efforts"]> = {};
    for (const role of modelSlots) {
      const model = this.models.get(selection[role] || "");
      if (role !== "brain" && role !== "background" && selection[role] && (!model || model.capabilities.embedding
          || model.capabilities.liveAudio || (["screen", "reader", "locator"].includes(role) && !model.capabilities.vision))) {
        if (strict) throw new Error("Choose a compatible model for this job.");
        selection[role] = "";
        continue;
      }
      const value = selection.efforts?.[role];
      if (value && effortsFor(model).includes(value)) efforts[role] = value;
      else if (strict && value) throw new Error("This model does not support the selected reasoning effort.");
      if (model?.provider !== CHATGPT_ID || !model.chatgpt) continue;
      const controls = model.chatgpt;
      const saved = selection.chatgpt?.[role];
      const choice = defaultChoice(model.id, controls);
      if (saved && saved.model === model.id) {
        const effort = controls.efforts.some(item => item.id === saved.effort) || (!controls.efforts.length && saved.effort === "");
        const speed = controls.speeds.some(item => item.id === saved.speed);
        if (strict && (!speed || !effort)) throw new Error("That effort or speed is unavailable for this ChatGPT model.");
        if (speed) choice.speed = saved.speed;
        if (effort) choice.effort = saved.effort;
      }
      clean[role] = choice;
    }
    if (Object.keys(efforts).length) selection.efforts = efforts;
    else delete selection.efforts;
    if (Object.keys(clean).length) selection.chatgpt = clean;
    else delete selection.chatgpt;
  }

  getSelection(): ModelSelection {
    return structuredClone(this.selection);
  }

  async setSelection(patch: Partial<ModelSelection>): Promise<ModelSelection> {
    const next = this.getSelection();
    for (const role of [...modelSlots, "live"] as const) {
      if (typeof patch[role] === "string" && patch[role] !== next[role]) {
        next[role] = patch[role];
        if (role !== "live" && next.efforts) delete next.efforts[role];
      }
    }
    for (const flag of ["fallbackAllowed", "offlineLocalFallback", "hybridEnabled", "specialistsEnabled", "liteMode"] as const) {
      if (typeof patch[flag] === "boolean") next[flag] = patch[flag];
    }
    if (patch.chatgpt) next.chatgpt = { ...next.chatgpt, ...patch.chatgpt };
    if (patch.efforts) next.efforts = { ...next.efforts, ...patch.efforts };
    if (next.backup1 && next.backup1 === next.backup2) throw new Error("Choose two different backups.");
    if (next.brain !== "auto" && !this.models.get(next.brain)) throw new Error(`Unknown model ${next.brain}`);
    if (next.background !== "auto" && !this.models.get(next.background)) throw new Error(`Unknown model ${next.background}`);
    if (!this.models.get(next.live)?.capabilities.liveAudio) throw new Error(`${next.live} is not a realtime voice model.`);
    this.validatePreferences(next, true);
    this.selection = next;
    await writeJsonFile(this.selectionFile, this.selection);
    for (const listener of this.listeners) listener(this.getSelection());
    return this.getSelection();
  }

  onSelectionChange(listener: (selection: ModelSelection) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Renderer-safe catalogue (no keys, no base URLs with credentials). */
  publicCatalogue() {
    return {
      selection: this.getSelection(),
      chatgpt: this.account?.status(),
      providers: [...this.providers.values()].map((provider) => ({
        id: provider.id,
        displayName: provider.displayName,
        apiType: provider.apiType,
        locality: provider.locality,
        enabled: provider.enabled,
        configured: Boolean(this.adapters.get(provider.id)?.isConfigured()),
        verificationError: this.availabilityError.get(provider.id) || null,
      })),
      models: this.allModels().map((model) => ({
        chatgpt: model.chatgpt,
        id: model.id,
        displayName: model.displayName,
        provider: model.provider,
        providerName: this.providers.get(model.provider)?.displayName || model.provider,
        locality: model.locality,
        tier: model.tier,
        capabilities: model.capabilities,
        contextLength: model.contextLength,
        recommendedTasks: model.recommendedTasks as ModelTask[],
        description: model.description || "",
        defaultEffort: typeof model.options?.thinkingLevel === "string" ? model.options.thinkingLevel : undefined,
        icon: model.icon || null,
        accent: model.accent || null,
        cost: model.cost,
        availability: this.availability(model),
      })),
    };
  }
}
