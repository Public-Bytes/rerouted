"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { binary, processOptions, stop, variantFor } = require("./antigravity-cli");
const { formatSseData, openaiChunk, SSE_DONE } = require("./sse");
const { extractEffort } = require("./providers/effort");

const DENIED = ["command", "read_file", "write_file", "read_url", "execute_url", "download_url"];
const encoder = new TextEncoder();

function toolDefinitions(body) {
  if (body.tool_choice === "none") return [];
  const only = body.tool_choice?.function?.name;
  return (body.tools || []).filter((tool) =>
    tool.type === "function" && /^[A-Za-z0-9_-]{1,64}$/.test(tool.function?.name || "") &&
    (!only || tool.function.name === only)
  ).map(({ function: fn }) => ({
    name: fn.name,
    description: fn.description || "",
    inputSchema: fn.parameters || { type: "object" },
  }));
}

function requestPrompt(messages) {
  const history = messages.map(({ role, content, tool_calls, tool_call_id }) => {
    if (Array.isArray(content)) {
      if (content.some((part) => part.type !== "text")) {
        throw Object.assign(new Error("Antigravity CLI accepts text messages."), { status: 400 });
      }
      content = content.map((part) => part.text).join("\n");
    }
    return { role, content, tool_calls, tool_call_id };
  });
  return "Continue this conversation using the message roles in the JSON below. Answer the latest user message or call a supplied tool.\n" +
    JSON.stringify(history);
}

function usageFrom(data = {}) {
  const cached = data.cache_read_tokens || 0;
  const prompt = (data.input_tokens || 0) + cached;
  const completion = (data.output_tokens || 0) + (data.thinking_tokens || 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: data.thinking_tokens || 0 },
  };
}

function errorResponse(error) {
  const message = String(error?.message || error)
    .replace(/https?:\/\/\S+/g, "[URL]")
    .replace(/\bBearer\s+\S+/gi, "[credential]")
    .slice(0, 400);
  const status = error?.status || (/not signed in|sign in again|authentication required/i.test(message) ? 401 : /quota|rate limit/i.test(message) ? 429 : 502);
  return Response.json({ error: { message } }, { status });
}

function configTools(home) {
  const directory = path.join(home, ".gemini", "config");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "mcp_config.json");
  const tmp = file + "." + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify({
    mcpServers: { rerouted: { command: process.execPath, args: [path.join(__dirname, "antigravity-mcp.js")] } },
  }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function* events(provider, { model, body, signal, spawnImpl = spawn }) {
  const prompt = requestPrompt(body.messages || []);
  const command = binary();
  const options = processOptions(provider.cliHome, signal || AbortSignal.timeout(60_000));
  const effort = extractEffort(body)?.level;
  const id = variantFor(provider, model, effort);
  if (!/^[A-Za-z][A-Za-z0-9.-]{0,99}$/.test(id || "")) {
    throw Object.assign(new Error("An Antigravity CLI model ID is required."), { status: 400 });
  }
  const tools = toolDefinitions(body);
  if (tools.length) configTools(provider.cliHome);
  const settings = {
    toolPermission: "request-review",
    permissions: {
      allow: tools.length ? ["mcp(rerouted/*)"] : [],
      deny: DENIED.map((tool) => tool + "(*)").concat(tools.length ? [] : ["mcp(*)"]),
    },
  };
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
    "--settings", JSON.stringify(settings), "--model", id];
  const schema = body.response_format?.type === "json_schema" ? body.response_format.json_schema?.schema : undefined;
  if (schema) args.push("--json-schema", JSON.stringify(schema));

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rerouted-agy-"));
  const callFile = path.join(directory, "calls.jsonl");
  let child;
  let poll;
  try {
    fs.writeFileSync(path.join(directory, "tools.json"), JSON.stringify(tools), { mode: 0o600 });
    fs.writeFileSync(callFile, "", { mode: 0o600 });
    child = spawnImpl(command, args, {
      ...options,
      cwd: directory,
      env: { ...options.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}), REROUTED_AGY_REQUEST: directory },
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    let failure;
    let diagnostic = "";
    child.on("error", (error) => { failure = error; });
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk) => { diagnostic = (diagnostic + chunk).slice(-3000); });
    const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
    child.stdin.end(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n");

    let firstCallAt;
    if (tools.length) {
      poll = setInterval(() => {
        try {
          if (!fs.statSync(callFile).size) return;
          firstCallAt ||= Date.now();
          if (Date.now() - firstCallAt > 300) stop(child);
        } catch {}
      }, 80);
    }
    const abort = () => stop(child);
    options.signal.addEventListener("abort", abort, { once: true });
    let allText = "";
    const steps = new Map();
    let usage;
    try {
      for await (const line of output) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const step = event.step_update;
        if (step?.usage) usage = step.usage;
        if (step?.step_type === "agent_response" && typeof step.text_delta === "string") {
          const previous = steps.get(step.step_index) || "";
          const done = /done|complete/i.test(String(step.status || ""));
          const delta = done && step.text_delta.startsWith(previous) ? step.text_delta.slice(previous.length) : step.text_delta;
          steps.set(step.step_index, previous + delta);
          if (delta) {
            allText += delta;
            yield { text: delta };
          }
        }
        if (event.event !== "result") continue;
        if (tools.length && fs.statSync(callFile).size) break;
        const result = event.result || {};
        if (result.status && result.status !== "SUCCESS") throw new Error(result.error?.message || result.error || "Antigravity CLI stopped.");
        const text = result.structured_output === undefined ? result.response : JSON.stringify(result.structured_output);
        if (!allText && text) {
          allText = text;
          yield { text };
        }
        if (allText || result.usage?.total_tokens) {
          yield { finish: "stop", usage: usageFrom(result.usage || usage) };
          return;
        }
        break;
      }
      options.signal.throwIfAborted();
      if (tools.length && fs.statSync(callFile).size) {
        const calls = fs.readFileSync(callFile, "utf8").trim().split("\n").map((line, index) => {
          const call = JSON.parse(line);
          return { index, id: "call_" + crypto.randomUUID(), type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } };
        });
        yield { tools: calls };
        yield { finish: "tool_calls", usage: usageFrom(usage) };
        return;
      }
      throw failure || new Error(diagnostic.trim().split("\n").at(-1) || "Antigravity CLI returned no answer.");
    } finally {
      options.signal.removeEventListener("abort", abort);
      output.close();
    }
  } finally {
    clearInterval(poll);
    if (child) stop(child);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function chat(provider, options) {
  const model = options.model;
  const id = "chatcmpl-" + crypto.randomUUID();
  const iterator = events(provider, options);
  try {
    const first = await iterator.next();
    if (options.stream) {
      let next = first;
      let caller = false;
      const body = new ReadableStream({
        async pull(controller) {
          try {
            if (!caller) {
              caller = true;
              controller.enqueue(encoder.encode(formatSseData(openaiChunk({ id, model, role: "assistant" }))));
              return;
            }
            if (next.done) {
              controller.enqueue(encoder.encode(SSE_DONE));
              controller.close();
              return;
            }
            const { text, tools, finish, usage } = next.value;
            const chunk = openaiChunk({ id, model, content: text, tool_calls: tools, finishReason: finish });
            controller.enqueue(encoder.encode(formatSseData(usage ? { ...chunk, usage } : chunk)));
            next = await iterator.next();
          } catch (error) {
            controller.enqueue(encoder.encode(formatSseData({ error: { message: error.message } })));
            controller.enqueue(encoder.encode(SSE_DONE));
            controller.close();
          }
        },
        cancel: () => iterator.return(),
      });
      return { response: new Response(body, { headers: { "content-type": "text/event-stream" } }), model };
    }
    let content = "";
    let tools, finish, usage;
    for (let next = first; !next.done; next = await iterator.next()) {
      content += next.value.text || "";
      tools = next.value.tools || tools;
      finish = next.value.finish || finish;
      usage = next.value.usage || usage;
    }
    const message = { role: "assistant", content: content || (tools ? null : "") };
    if (tools) message.tool_calls = tools.map(({ index, ...tool }) => tool);
    return { response: Response.json({
      id, model, object: "chat.completion", created: Math.floor(Date.now() / 1000),
      choices: [{ index: 0, message, finish_reason: finish || "stop" }], usage,
    }), model };
  } catch (error) {
    return { response: errorResponse(error), model };
  }
}

module.exports = { chat };
