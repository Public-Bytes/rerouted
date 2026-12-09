"use strict";

const fs = require("node:fs");
const { createInterface } = require("node:readline");

async function main() {
  const requestDir = process.env.REROUTED_AGY_REQUEST;
  if (!requestDir) return;
  const tools = JSON.parse(fs.readFileSync(requestDir + "/tools.json", "utf8"));
  const known = new Set(tools.map((tool) => tool.name));
  const send = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");

  for await (const line of createInterface({ input: process.stdin })) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (!message || message.id === undefined) continue;
    const { id, method, params } = message;
    if (method === "initialize") {
      send(id, { result: { protocolVersion: params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "rerouted", version: "1" } } });
    } else if (method === "tools/list") {
      send(id, { result: { tools } });
    } else if (method === "tools/call" && known.has(params?.name)) {
      // The OpenAI client receives the call and owns its execution.
      fs.appendFileSync(requestDir + "/calls.jsonl", JSON.stringify({ name: params.name, args: params.arguments || {} }) + "\n");
    } else if (method === "ping") {
      send(id, { result: {} });
    } else {
      send(id, { error: { code: -32601, message: "Unknown MCP method or tool" } });
    }
  }
}

main().catch(() => { process.exitCode = 1; });
