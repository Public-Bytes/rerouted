"use strict";

const crypto = require("node:crypto");
const { OAUTH } = require("../constants");
const { identityFromTokens } = require("../oauth-identity");
const { extractEffort } = require("./effort");
const { textFromOpenAiContent, toResponsesContent } = require("./content");
const responses = require("./chatgpt");

const cfg = OAUTH.xai;
const CLIENT_VERSION = "1.0.100";
const MODELS_URL = new URL("models", cfg.chatUrl).href;
const VIRTUAL_MODEL = /^grok-4\.5-(high|medium|low)$/;

function resolveModel(model) {
  const requested = String(model || "");
  const match = requested.match(VIRTUAL_MODEL);
  return {
    requested,
    upstream: match ? "grok-4.5" : requested,
    modelEffort: match ? match[1] : null,
  };
}

function normalizeEffort(level, fallback = "high") {
  if (level === "low" || level === "medium" || level === "high") return level;
  if (level === "minimal" || level === "none") return "low";
  if (level === "xhigh" || level === "max") return "high";
  return fallback;
}

function textContent(content) {
  return textFromOpenAiContent(content);
}

function toResponsesInput(messages) {
  const input = [];
  for (const message of messages || []) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: textContent(message.content),
      });
      continue;
    }

    const content = toResponsesContent(message.content, message.role, { collapseText: true });
    if (
      (typeof content === "string" ? content : content.length) ||
      !Array.isArray(message.tool_calls) ||
      !message.tool_calls.length
    ) {
      input.push({
        type: "message",
        role: message.role || "user",
        content,
      });
    }
    for (const call of message.tool_calls || []) {
      if (!call?.function?.name) continue;
      input.push({
        type: "function_call",
        call_id: call.id,
        name: call.function.name,
        arguments:
          typeof call.function.arguments === "string"
            ? call.function.arguments
            : JSON.stringify(call.function.arguments || {}),
      });
    }
  }
  if (!input.length) input.push({ type: "message", role: "user", content: "Hello" });
  return input;
}

function toResponsesTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  const converted = [];
  for (const tool of tools.slice(0, 200)) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type !== "function") {
      converted.push({ ...tool });
      continue;
    }
    const fn = tool.function || tool;
    if (!fn.name) continue;
    converted.push({
      type: "function",
      name: fn.name,
      ...(fn.description ? { description: fn.description } : {}),
      parameters: fn.parameters || { type: "object", properties: {} },
    });
  }
  return converted.length ? converted : undefined;
}

function toResponsesToolChoice(choice) {
  if (!choice || typeof choice !== "object" || choice.type !== "function") return choice;
  const name = choice.name || choice.function?.name;
  return name ? { type: "function", name } : undefined;
}

function toResponsesBody(body = {}, model, grokReasoning) {
  const resolved = resolveModel(model || body.model);
  const payload = {
    model: resolved.upstream,
    input: Array.isArray(body.input)
      ? body.input.map((item) =>
          item && typeof item === "object" && !Array.isArray(item) ? { ...item } : item
        )
      : toResponsesInput(body.messages),
    stream: true,
    store: false,
  };

  const tools = toResponsesTools(body.tools);
  if (tools) payload.tools = tools;
  const toolChoice = toResponsesToolChoice(body.tool_choice);
  if (toolChoice !== undefined) payload.tool_choice = toolChoice;
  if (body.parallel_tool_calls !== undefined) {
    payload.parallel_tool_calls = body.parallel_tool_calls;
  }
  if (body.temperature !== undefined) payload.temperature = body.temperature;
  if (body.top_p !== undefined) payload.top_p = body.top_p;
  if (body.text !== undefined) payload.text = body.text;
  if (body.metadata !== undefined) payload.metadata = body.metadata;
  if (body.prompt_cache_key !== undefined) payload.prompt_cache_key = body.prompt_cache_key;

  const maxOutputTokens = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens;
  if (maxOutputTokens !== undefined) payload.max_output_tokens = maxOutputTokens;

  // Older saved Composer entries predate capability discovery.
  if (grokReasoning?.supported ?? !/grok-composer/i.test(resolved.upstream)) {
    const explicit = extractEffort(body);
    const modelEffort = resolved.modelEffort || grokReasoning?.default || "high";
    const effort = grokReasoning?.efforts?.includes(explicit?.level)
      ? explicit.level
      : normalizeEffort(explicit?.level, modelEffort);
    payload.reasoning = {
      effort,
      summary: body.reasoning?.summary || "concise",
    };
    const include = Array.isArray(body.include) ? [...body.include] : [];
    if (!include.includes("reasoning.encrypted_content")) {
      include.push("reasoning.encrypted_content");
    }
    payload.include = include;
  } else if (Array.isArray(body.include)) {
    const include = body.include.filter((item) => item !== "reasoning.encrypted_content");
    if (include.length) payload.include = include;
  }

  return payload;
}

function authHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": `grok-shell/${CLIENT_VERSION} (${process.platform}; ${process.arch === "x64" ? "x86_64" : process.arch})`,
    "x-xai-token-auth": "xai-grok-cli",
    "x-grok-client-identifier": "grok-shell",
    "x-grok-client-version": CLIENT_VERSION,
  };
}

function requestHeaders(accessToken, model, body) {
  const sessionId = crypto.randomUUID();
  const userTurns = (body.messages || []).filter((message) => message?.role === "user").length;
  return {
    ...authHeaders(accessToken),
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "x-authenticateresponse": "authenticate-response",
    "x-grok-session-id": sessionId,
    "x-grok-conv-id": sessionId,
    "x-grok-req-id": crypto.randomUUID(),
    "x-grok-turn-idx": String(Math.max(1, userTurns)),
    "x-grok-model-override": model,
  };
}

async function refreshToken(provider, { fetchImpl = fetch, signal } = {}) {
  if (!provider.refreshToken) throw new Error("No xAI refresh token");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: provider.refreshToken,
    client_id: cfg.clientId,
  });
  const res = await fetchImpl(cfg.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal,
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    const err = new Error(`xAI refresh failed: ${res.status} ${t.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || provider.refreshToken,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    ...identityFromTokens("xai", data),
  };
}

async function chat(
  provider,
  { model, body = {}, stream, signal, fetchImpl = fetch, onTokenRefresh } = {}
) {
  const requestedModel = model || body.model;
  if (!requestedModel) throw new Error("Select a Grok model first.");
  const resolved = resolveModel(requestedModel);
  const modelConfig = provider.models?.find((entry) => entry.id === resolved.upstream);
  const payload = toResponsesBody(body, requestedModel, modelConfig?.grokReasoning);

  async function once(accessToken) {
    return fetchImpl(cfg.chatUrl, {
      method: "POST",
      headers: requestHeaders(accessToken, payload.model, body),
      body: JSON.stringify(payload),
      signal,
    });
  }

  let res = await once(provider.accessToken || provider.apiKey);
  if (res.status === 401 && provider.refreshToken) {
    const tokens = await refreshToken(provider, { fetchImpl, signal });
    if (onTokenRefresh) await onTokenRefresh(tokens);
    Object.assign(provider, tokens);
    res = await once(provider.accessToken);
  }
  return {
    response: res,
    model: requestedModel,
    translate: "responses",
    clientStream: !!stream,
  };
}

async function discoverModels(provider, { fetchImpl = fetch, onTokenRefresh } = {}) {
  const signal = AbortSignal.timeout(15_000);
  const request = (accessToken) => fetchImpl(MODELS_URL, {
    headers: { ...authHeaders(accessToken), Accept: "application/json" },
    redirect: "error",
    signal,
  });
  let response = await request(provider.accessToken);
  if (response.status === 401 && provider.refreshToken && onTokenRefresh) {
    await response.body?.cancel();
    const tokens = await refreshToken(provider, { fetchImpl, signal });
    await onTokenRefresh(tokens);
    response = await request(tokens.accessToken);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Grok model discovery failed (HTTP ${response.status}).`);
  }
  const { data } = await response.json();
  if (!Array.isArray(data)) throw new Error("Grok returned an invalid model list.");
  return data.flatMap((entry) => {
    const id = entry?.id || entry?.model;
    if (typeof id !== "string" || !id.trim() || (entry.api_backend && entry.api_backend !== "responses")) return [];
    const model = { id, name: typeof entry.name === "string" && entry.name.trim() ? entry.name : id, enabled: true };
    if (typeof entry.supports_reasoning_effort === "boolean") {
      model.grokReasoning = {
        supported: entry.supports_reasoning_effort,
        default: typeof entry.reasoning_effort === "string" ? entry.reasoning_effort : null,
        efforts: (Array.isArray(entry.reasoning_efforts) ? entry.reasoning_efforts : [])
          .map((effort) => effort?.value)
          .filter((effort) => typeof effort === "string"),
      };
    }
    return [model];
  });
}

function mergeDiscoveredModels(saved, discovered) {
  const models = new Map((saved || []).map((model) => [model.id, model]));
  for (const model of discovered) {
    models.set(model.id, { ...model, enabled: models.get(model.id)?.enabled !== false });
  }
  return [...models.values()];
}

function listModels(provider) {
  return provider.models || [];
}

module.exports = {
  chat,
  listModels,
  discoverModels,
  mergeDiscoveredModels,
  refreshToken,
  resolveModel,
  normalizeEffort,
  toResponsesBody,
  fromResponsesJson: responses.fromResponsesJson,
  pipeResponsesSse: responses.pipeResponsesSse,
  cfg,
};
