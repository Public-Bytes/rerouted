"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { it } = require("node:test");
const agy = require("../src/lib/antigravity-cli");
const { chat } = require("../src/lib/antigravity-chat");
const { createGateway } = require("../src/lib/gateway");
const { createRouter } = require("../src/lib/router");
const { createStore } = require("../src/lib/store");

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rerouted-agy-test-"));
  const exe = path.join(root, "agy");
  const previous = process.env.REROUTED_AGY_BIN;
  process.env.REROUTED_AGY_BIN = exe;
  t.after(() => {
    if (previous === undefined) delete process.env.REROUTED_AGY_BIN;
    else process.env.REROUTED_AGY_BIN = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(exe, `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const args = process.argv.slice(2);
const marker = process.env.HOME + "/signed-in";
if (args[0] === "models") {
  if (!fs.existsSync(marker)) process.exit(1);
  console.log("Fetching available models...\\ngemini-4-neon-low\\tGemini 4 Neon (Low)\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-carbon-medium\\tGemini 4 Carbon (Medium)");
  process.exit(0);
}
if (!args.length) {
  process.stdout.write("Select login method");
  let showedUrl = false;
  process.stdin.setRawMode?.(true);
  process.stdin.on("data", (bytes) => {
    if (!showedUrl) {
      showedUrl = true;
      process.stdout.write("\\r\\nhttps://accounts.google.com/o/oauth2/v2/auth?state=fixture\\r\\n");
    } else if (bytes.toString().includes("fixture-code")) {
      fs.writeFileSync(marker, "yes");
    }
  });
} else {
  let body = "";
  process.stdin.on("data", (bytes) => { body += bytes; });
  process.stdin.on("end", () => {
    const prompt = JSON.parse(body).message.content;
    const value = args[args.indexOf("--model") + 1];
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
    if (!settings.permissions.deny.includes("command(*)")) process.exit(2);
    if (prompt.includes("tools please")) {
      fs.appendFileSync(process.env.REROUTED_AGY_REQUEST + "/calls.jsonl", JSON.stringify({ name: "lookup", args: { query: "test" } }) + "\\n");
      console.log(JSON.stringify({ event: "result", result: {status:"SUCCESS"} }));
      return;
    }
    if (prompt.includes("refuse me")) {
      console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "Authentication required." } }));
      return;
    }
    console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: value } }));
    console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: value, usage: { input_tokens: 12, cache_read_tokens: 8, output_tokens: 3 } } }));
  });
}
`, { mode: 0o700 });
  return root;
}

it("connects through the CLI and reads only its models for the isolated sign-in", async (t) => {
  const root = setup(t);
  const login = agy.createLogin(root);
  t.after(() => login.cancel());
  const opened = await login.start();
  assert.equal(new URL(opened.authUrl).hostname, "accounts.google.com");
  assert.equal(opened.needsPaste, true);
  const account = await login.complete("fixture-code");
  assert.equal(path.dirname(account.cliHome), root);
  assert.deepEqual(account.models, [
    { id: "gemini-4-neon", name: "Gemini 4 Neon", enabled: true, antigravityIds: ["gemini-4-neon-low", "gemini-4-neon-high"] },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon", enabled: true, antigravityIds: ["gemini-4-carbon-medium"] },
  ]);
});

it("uses the listed effort variants, reports usage, and streams OpenAI events", async (t) => {
  const cliHome = setup(t);
  const provider = { cliHome, models: [{ id: "gemini-4-neon", antigravityIds: ["gemini-4-neon-low", "gemini-4-neon-high"] }] };
  const model = "gemini-4-neon";
  const body = { messages: [{ role: "user", content: "Hello" }], reasoning_effort: "high" };
  const result = await chat(provider, { model, body });
  const value = await result.response.json();
  assert.equal(value.choices[0].message.content, "gemini-4-neon-high");
  assert.equal(value.usage.prompt_tokens, 20);
  assert.equal(value.usage.prompt_tokens_details.cached_tokens, 8);
  const streamed = await chat(provider, { model, body, stream: true });
  const events = await streamed.response.text();
  assert.match(events, /gemini-4-neon-high/);
  assert.match(events, /data: \[DONE\]/);
});

it("returns the tool call to the client and returns a CLI sign-in failure as 401", async (t) => {
  const cliHome = setup(t);
  const provider = { cliHome };
  const model = "gemini-4-neon-high";
  const body = {
    messages: [{ role: "user", content: "tools please" }],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
  };
  const result = await chat(provider, { model, body });
  const value = await result.response.json();
  assert.equal(value.choices[0].finish_reason, "tool_calls");
  assert.equal(value.choices[0].message.tool_calls[0].function.name, "lookup");
  const refused = await chat(provider, { model, body: { messages: [{ role: "user", content: "refuse me" }] }, stream: true });
  assert.equal(refused.response.status, 401);
});

it("preserves Antigravity CLI responses through the gateway", async (t) => {
  const cliHome = setup(t);
  const store = createStore(path.join(cliHome, "rerouted-config.json"));
  store.seed({ providers: [{
    id: "prov_cli_gemini",
    type: "antigravity",
    cliHome,
    enabled: true,
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", enabled: true, antigravityIds: ["gemini-4-neon-high"] }],
  }] });
  const gateway = createGateway({ store, router: createRouter({ store }) });
  const server = http.createServer((req, res) => gateway.handle(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
    const request = (stream) => fetch(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + store.load().apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "antigravity/gemini-4-neon",
        messages: [{ role: "user", content: "Hello" }],
        reasoning_effort: "high",
        stream,
      }),
    });

    const complete = await request(false);
    assert.equal(complete.status, 200);
    const json = await complete.json();
    assert.equal(json.choices[0].message.content, "gemini-4-neon-high");
    assert.equal(json.usage.prompt_tokens_details.cached_tokens, 8);
    const streaming = await request(true);
    assert.equal(streaming.status, 200);
    const output = await streaming.text();
    assert.match(output, /"content":"gemini-4-neon-high"/);
    assert.match(output, /"cached_tokens":8/);
    assert.match(output, /data: \[DONE\]/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
