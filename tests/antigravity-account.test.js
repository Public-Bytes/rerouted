"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const antigravity = require("../src/lib/providers/antigravity");
const { runProviderModelTest } = require("../src/lib/model-test");

describe("Antigravity account models", () => {
  it("refreshes the token and loads the Gemini models in the account picker", async () => {
    const provider = { accessToken: "expired", refreshToken: "refresh" };
    const requests = [];
    const persisted = [];
    const result = await antigravity.discoverModels(provider, {
      onTokenRefresh: async (tokens) => persisted.push(tokens),
      fetchImpl: async (url, request) => {
        requests.push([url, request]);
        if (url === antigravity.cfg.tokenUrl) {
          return Response.json({ access_token: "fresh", expires_in: 3600 });
        }
        if (request.headers.Authorization === "Bearer expired") {
          return new Response(null, { status: 401 });
        }
        if (url.endsWith(":loadCodeAssist")) {
          return Response.json({ cloudaicompanionProject: { id: "account-project" } });
        }
        assert.equal(url, `${antigravity.cfg.accountUrl}/v1internal:fetchAvailableModels`);
        assert.deepEqual(JSON.parse(request.body), { project: "account-project" });
        return Response.json({
          agentModelSorts: [{
            displayName: "Recommended",
            groups: [{ modelIds: [
              "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen",
              "gemini-internal", "gemini-no-name", "gemini-image",
            ] }],
          }],
          imageGenerationModelIds: ["gemini-image"],
          models: {
            "gemini-4-neon": { displayName: "Gemini 4 Neon" },
            "gemini-4-carbon": { displayName: "Gemini 4 Carbon" },
            "gemini-4-hydrogen": { displayName: "Gemini 4 Hydrogen" },
            "gemini-4-hydrogen-sonar": {},
            "gemini-internal": { displayName: "Internal", isInternal: true },
            "gemini-no-name": {},
            "gemini-image": { displayName: "Image generator" },
            "gemini-compatibility-alias": { displayName: "Compatibility alias" },
            "tab-completion": {},
          },
        });
      },
    });

    assert.equal(requests.length, 4);
    assert.ok(requests.every(([, request]) => request.signal === requests[0][1].signal));
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].accessToken, "fresh");
    assert.deepEqual(result, {
      projectId: "account-project",
      models: [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", enabled: true },
        { id: "gemini-4-carbon", name: "Gemini 4 Carbon", enabled: true },
        { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", enabled: true },
      ],
      hiddenModelIds: [
        "gemini-4-hydrogen-sonar", "gemini-internal", "gemini-no-name",
        "gemini-image", "gemini-compatibility-alias",
      ],
    });
  });

  it("rejects legacy bundled and metadata IDs before sending an upstream request", async () => {
    for (const model of ["gemini-3-flash-agent", "gemini-pro-agent", "gemini-4-hydrogen-sonar"]) {
      const result = await antigravity.chat({ accessToken: "test-token" }, {
        model,
        fetchImpl: async () => assert.fail(`Unexpected request for ${model}`),
      });
      assert.equal(result.response.status, 404);
      assert.match((await result.response.json()).error.message, /outside Google's Antigravity model picker/);
    }
  });

  it("looks up the project for an existing account before testing a model", async () => {
    const requests = [];
    const fetchImpl = async (url, request) => {
      requests.push({ url, body: JSON.parse(request.body) });
      if (url.endsWith(":loadCodeAssist")) {
        return Response.json({ cloudaicompanionProject: "account-project" });
      }
      return Response.json({ response: { candidates: [{ content: { parts: [{ text: "ok" }] } }] } });
    };
    const tested = await runProviderModelTest({
      adapter: {
        chat: (provider, options) => antigravity.chat(provider, { ...options, fetchImpl }),
      },
      provider: { accessToken: "test-token" },
      model: "gemini-current",
    });
    assert.deepEqual(tested, { ok: true });
    assert.deepEqual(requests.map(({ url }) => url.split(":").at(-1)), ["loadCodeAssist", "generateContent"]);
    assert.equal(requests[1].body.project, "account-project");
    assert.equal(requests[1].body.model, "gemini-current");
  });

  it("uses the saved project and preserves the 404 when Google rejects a model", async () => {
    const result = await antigravity.chat(
      { accessToken: "test-token", projectId: "saved-project" },
      {
        model: "unavailable-model",
        fetchImpl: async (url, request) => {
          assert.match(url, /:generateContent$/);
          assert.equal(JSON.parse(request.body).project, "saved-project");
          return Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 });
        },
      }
    );
    assert.equal(result.response.status, 404);
    assert.match((await result.response.json()).error.message, /unavailable-model.*Refresh models/);
  });
});
