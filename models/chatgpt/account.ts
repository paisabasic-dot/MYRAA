import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { createLocalJWKSet, jwtVerify } from "jose";
import type { ChatGPTStatus } from "../../shared/chatgpt";
import { ModelError } from "../types";

// OpenAI Sign in with ChatGPT for a personal/local app. No Codex credential
// files, copied client IDs, backend-api endpoints or secrets in the renderer.
const ISSUER = "https://auth.openai.com";
const RESOURCE = "https://api.openai.com/v1";
const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const SECRET = "oauth:chatgpt:v1";
const random = () => randomBytes(32).toString("base64url");

interface Registration { key: string; client: string; subject: string; email?: string; welcomed?: boolean }
interface Grant {
  access: string; refresh: string; expires: number; earliest: number;
  scopes: string[]; idToken: string;
}
interface RecordData {
  host: string;
  registration?: Registration;
  // Only the active registration can have a renewable session. Remembering
  // other registrations lets users reconnect without creating new clients.
  others?: Registration[];
  grant?: Grant;
}
interface Pending {
  server: Server; abort: AbortController; timer?: NodeJS.Timeout;
  state: string; nonce: string; verifier: string; redirect: string;
  used: boolean; previous?: Registration; authorize?: string; opening?: boolean;
}
export interface AccountIO {
  read: (name: string) => string | undefined;
  write: (name: string, value: string) => void;
  open: (url: string) => boolean | Promise<boolean>;
  fetch?: typeof fetch;
}
export class PlanError extends ModelError {
  get userMessage() { return this.message; }
}
const signIn = () => new PlanError("AUTH", "Reconnect ChatGPT in Settings → AI models & keys.", { retryable: false });

/** Keep endpoint errors generic. OAuth responses can contain credentials. */
function requireGrant(raw: any, previous?: Grant): Grant {
  const scopes = typeof raw.scope === "string" ? raw.scope.split(/\s+/) : previous?.scopes || [];
  if (!scopes.includes("chatgpt.tokens.use.direct") || !scopes.includes("resource.invoke")) {
    throw new PlanError("AUTH", "ChatGPT plan access was not granted. Check your plan and approve plan usage when connecting.", { retryable: false });
  }
  const expires = Number(raw.expires_in);
  if (!Number.isFinite(expires) || expires <= 0 || typeof raw.access_token !== "string" || !raw.access_token
      || typeof raw.refresh_token !== "string" || !raw.refresh_token || String(raw.token_type).toLowerCase() !== "bearer") {
    throw signIn();
  }
  return { access: raw.access_token, refresh: raw.refresh_token, expires: Date.now() + expires * 1000,
    earliest: Number(raw.earliest_refresh_at || 0) * 1000 || 0, scopes,
    idToken: previous?.idToken || raw.id_token };
}

export class ChatGPTAccount {
  private data: RecordData;
  private pending?: Pending;
  private refreshing?: Promise<Grant>;
  private session = new AbortController();
  private signingOut = false;
  private persisted = false;
  private readonly http: typeof fetch;
  private error?: string;
  onChange: () => void | Promise<void> = () => {};
  constructor(private readonly io: AccountIO) {
    this.http = io.fetch ?? fetch;
    this.data = { host: "urn:uuid:" + randomUUID() };
    const saved = io.read(SECRET);
    if (saved) {
      try {
        const record: RecordData = JSON.parse(saved);
        if (record.host?.startsWith("urn:uuid:")) { this.data = record; this.persisted = true; }
      } catch { this.error = "Reconnect ChatGPT to repair the local connection."; }
    }
  }

  private save(record: RecordData) {
    // The Windows store uses DPAPI. Encode Unicode before PowerShell stdin.
    this.io.write(SECRET, JSON.stringify(record).replace(/[^\x20-\x7e]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
    this.data = record;
    this.persisted = true;
  }
  private registrations(): Registration[] {
    return [...(this.data.registration ? [this.data.registration] : []), ...(this.data.others || [])];
  }
  status(): ChatGPTStatus {
    return { connected: !!this.data.grant && !this.signingOut, canReconnect: !!this.data.registration,
      email: this.data.grant ? this.data.registration?.email : undefined, waiting: !!this.pending,
      completing: !!this.pending?.used,
      accounts: this.registrations().map(({ key, email }) => ({ key, label: (email || "ChatGPT account") + " · " + key.slice(0, 6) })),
      welcome: !!this.data.grant && !this.data.registration?.welcomed, error: this.error };
  }
  dismiss() {
    const registration = this.data.registration;
    if (registration && this.data.grant) this.save({ ...this.data, registration: { ...registration, welcomed: true } });
  }
  async usage() { if (!await this.io.open("https://chatgpt.com/settings/usage")) throw new Error("Could not open ChatGPT settings."); }

  /** Reuse this attempt's loopback server and PKCE challenge. The authorization
   * URL stays in the backend and the private desktop IPC channel. */
  async reopen() {
    const p = this.pending;
    if (!p || !p.authorize || p.used || p.opening) return;
    p.opening = true;
    this.error = undefined;
    let opened = false;
    try { opened = await this.io.open(p.authorize); }
    catch { /* Do not log errors that can contain the authorization URL. */ }
    finally { p.opening = false; }
    if (!opened && this.pending === p && !p.used) {
      this.error = "Windows could not open your browser. Use Open browser again or check your default browser.";
    }
  }

  private end(p: Pending) {
    if (this.pending !== p) return;
    clearTimeout(p.timer);
    this.pending = undefined;
    p.abort.abort();
    p.server.close();
    p.server.closeIdleConnections();
  }
  cancel() { if (this.pending) { this.end(this.pending); this.error = undefined; } }
  shutdown() { this.cancel(); this.session.abort(); }

  async login(key?: string) {
    if (this.signingOut || this.data.grant) throw new Error("Disconnect the current ChatGPT account first.");
    if (this.pending) return;
    const previous = key === "new" ? undefined : key ? this.registrations().find(r => r.key === key) : this.data.registration;
    if (key && key !== "new" && !previous) throw new Error("Choose a saved account or add another account.");
    this.error = undefined;
    if (!this.persisted) this.save(this.data);
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 });
    const p: Pending = { server, abort: new AbortController(), state: random(), nonce: random(),
      verifier: random(), redirect: "", previous, used: false };
    this.pending = p;
    server.on("request", async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      const reject = () => { res.statusCode = 400; res.end("Invalid or expired sign-in attempt."); };
      if (!p.redirect || req.method !== "GET" || req.headers.host !== new URL(p.redirect).host
          || !req.url?.startsWith("/auth/callback?") || p.used || this.pending !== p) return reject();
      const q = new URLSearchParams(req.url.slice(req.url.indexOf("?") + 1));
      const state = Buffer.from(q.get("state") || "");
      if (q.getAll("state").length !== 1 || state.length !== p.state.length || !timingSafeEqual(state, Buffer.from(p.state))) return reject();
      p.used = true;
      try {
        if (q.has("error")) throw new PlanError("AUTH", "Sign-in was cancelled or access was declined.");
        const client = q.get("client_id") ?? p.previous?.client;
        const code = q.get("code");
        if (!client || client === "dynamic_agent_client" || !/^[\w.-]{1,256}$/.test(client)
            || (p.previous && client !== p.previous.client) || !code || q.getAll("code").length !== 1 || q.getAll("client_id").length > 1) {
          throw new PlanError("AUTH", "ChatGPT registration was incomplete. Please try again.");
        }
        const raw = await this.exchange({ grant_type: "authorization_code", client_id: client, code,
          code_verifier: p.verifier, redirect_uri: p.redirect }, p.abort.signal);
        const keys = await this.http(ISSUER + "/.well-known/jwks.json", {
          signal: AbortSignal.any([p.abort.signal, AbortSignal.timeout(12_000)]), redirect: "error",
        });
        if (!keys.ok || typeof raw.id_token !== "string") throw signIn();
        const { payload } = await jwtVerify(raw.id_token, createLocalJWKSet(await keys.json()), {
          issuer: ISSUER, audience: client, algorithms: ["RS256"], requiredClaims: ["sub", "exp", "nonce"],
        });
        if (!payload.sub || payload.nonce !== p.nonce || (p.previous && payload.sub !== p.previous.subject)
          || (payload.azp && payload.azp !== client)) throw new PlanError("AUTH", "ChatGPT account verification failed. Try signing in again.");
        if (this.pending !== p || p.abort.signal.aborted) return reject();
        const others = this.registrations().filter(r => r.key !== p.previous?.key);
        if (others.some(r => r.client === client)) throw new PlanError("AUTH", "Choose this saved account to sign in again.");
        const registration = { key: p.previous?.key || randomUUID(), client, subject: payload.sub,
          welcomed: p.previous?.welcomed, email: typeof payload.email === "string" ? payload.email.slice(0, 254) : p.previous?.email };
        this.save({ ...this.data, registration, others, grant: undefined });
        const grant = requireGrant(raw);
        this.save({ ...this.data, grant });
        this.session = new AbortController();
        res.end("ChatGPT is connected to MYRAA. Close this tab and return to AI models & keys.");
        await this.onChange();
      } catch (error) {
        if (this.pending === p) this.error = error instanceof PlanError ? error.message : "ChatGPT sign-in could not be verified. Try again.";
        if (!res.writableEnded) { res.statusCode = 400; res.end("Sign-in did not complete. Return to MYRAA to try again."); }
      } finally { this.end(p); }
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      if (this.pending !== p) { server.close(); return; }
      const address = server.address();
      if (!address || typeof address === "string") throw new Error();
      p.redirect = "http://127.0.0.1:" + address.port + "/auth/callback";
      const params = new URLSearchParams({
        client_id: p.previous?.client || "dynamic_agent_client",
        ...(!p.previous ? { agent_name_hint: "MYRAA" } : {}),
        ext_agent_host_id: this.data.host, response_type: "code", redirect_uri: p.redirect, scope: SCOPE,
        resource: RESOURCE, state: p.state, nonce: p.nonce, code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(p.verifier).digest("base64url"),
      });
      p.timer = setTimeout(() => { this.error = "Sign-in timed out. Try again."; this.end(p); }, 10 * 60_000);
      p.timer.unref();
      p.authorize = ISSUER + "/api/accounts/authorize?" + params;
      await this.reopen();
    } catch {
      this.end(p);
      throw new Error("Could not start the local ChatGPT sign-in listener. Please try again.");
    }
  }

  private async exchange(fields: Record<string, string>, signal: AbortSignal) {
    const res = await this.http(ISSUER + "/api/accounts/oauth/token", {
      method: "POST", body: new URLSearchParams({ ...fields, resource: RESOURCE }), redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!res.ok) {
      if (res.status >= 500 || res.status === 429) throw new PlanError("SERVER", "ChatGPT sign-in is temporarily unavailable. Retry shortly.");
      throw signIn();
    }
    return await res.json();
  }

  private async renew(old: Grant): Promise<Grant> {
    const registration = this.data.registration;
    if (!registration || this.signingOut) throw signIn();
    try {
      const raw = await this.exchange({ grant_type: "refresh_token", client_id: registration.client, refresh_token: old.refresh }, this.session.signal);
      const grant = requireGrant(raw, old);
      if (this.data.grant !== old) throw signIn();
      this.save({ ...this.data, grant });
      return grant;
    } catch (e) {
      if (e instanceof PlanError && e.code === "AUTH" && this.data.grant === old) {
        this.save({ ...this.data, grant: undefined });
        this.error = e.message;
        void this.onChange();
      }
      throw e;
    }
  }

  async request(endpoint: "models" | "responses", signal: AbortSignal, body?: object): Promise<Response> {
    let grant = this.data.grant;
    if (!grant || this.signingOut) throw signIn();
    const combined = AbortSignal.any([signal, this.session.signal]);
    if (Date.now() >= grant.expires - 60_000 && Date.now() >= grant.earliest) {
      this.refreshing ??= this.renew(grant).finally(() => { this.refreshing = undefined; });
      grant = await this.refreshing;
    }
    combined.throwIfAborted();
    if (this.data.grant !== grant || this.signingOut) throw signIn();
    return this.http(RESOURCE + "/" + endpoint, {
      method: body ? "POST" : "GET", signal: combined, redirect: "error",
      headers: { Authorization: "Bearer " + grant.access, ...(body ? { "Content-Type": "application/json", Accept: "text/event-stream" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async logout(forget = false, key?: string) {
    if (forget && key && key !== this.data.registration?.key) {
      if (this.data.grant || this.pending || this.signingOut) throw new Error("Sign out before removing another account.");
      this.save({ ...this.data, others: this.data.others?.filter(r => r.key !== key) });
      return;
    }
    this.cancel();
    if (this.signingOut) return;
    this.signingOut = true;
    this.error = undefined;
    try {
      await this.refreshing?.catch(() => {});
      this.session.abort();
      const { registration, grant } = this.data;
      if (grant && registration) {
        let confirmed = false;
        for (let attempt = 0; attempt < 2; ++attempt) {
          try {
            const res = await this.http(ISSUER + "/api/accounts/oauth/revoke", {
              method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
              body: new URLSearchParams({ token: grant.refresh, token_type_hint: "refresh_token", client_id: registration.client }),
            });
            if (res.status === 200) { confirmed = true; break; }
            if (res.status < 500) break;
          } catch { /* Retry one transient failure without exposing token details. */ }
          if (!attempt) await new Promise(r => setTimeout(r, 400));
        }
        if (!confirmed) this.error = "Signed out locally. Disconnect MYRAA in ChatGPT settings to confirm revocation.";
      }
      const remaining = this.registrations().slice(forget ? 1 : 0);
      this.save({ ...this.data, grant: undefined, registration: remaining[0], others: remaining.slice(1) });
    } finally { this.signingOut = false; await this.onChange(); }
  }
}
