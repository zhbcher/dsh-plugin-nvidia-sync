import test from "node:test";
import assert from "node:assert/strict";
import * as S from "../lib/sources.mjs";

const SAMPLE_PATCH = `
- id: llm-pi-ai
  config:
    providers:
      openai:
        apiKeyEnv: OPENAI_API_KEY
        models:
          - id: gpt-4o
      nvidia:
        apiKeyEnv: NVIDIA_API_KEY
        baseURL: https://integrate.api.nvidia.com/v1
        api: openai-completions
        streamIdleTimeoutMs: 900000
        models:
          - id: old/model-1
            name: old/model-1
            contextWindow: 128000
            maxTokens: 4096
            input:
              - text
          - id: old/model-2
            name: old/model-2
            contextWindow: 64000
            maxTokens: 2048
            input:
              - text
              - image
      st:
        apiKeyEnv: ST_API_KEY
        models:
          - id: deepseek-v4-flash
`;

test("patchPiAi extracts nvidia models correctly", () => {
  const parsed = S.patchPiAi(SAMPLE_PATCH);
  assert.ok(parsed, "should parse patch");
  const nv = parsed.providers.find((p) => p.name === "nvidia");
  assert.ok(nv, "should find nvidia provider");
  assert.equal(nv.models.length, 2);
  assert.equal(nv.models[0].id, "old/model-1");
  assert.deepEqual(nv.models[1].input, ["text", "image"]);
});

test("replacePatchNvidia replaces models while preserving provider attributes", () => {
  const newModels = [
    {
      id: "stepfun-ai/step-5-preview",
      name: "stepfun-ai/step-5-preview",
      contextWindow: 1000000,
      maxTokens: 65536,
      input: ["text"],
    },
    {
      id: "meta/llama-3.2-11b-vision-instruct",
      name: "meta/llama-3.2-11b-vision-instruct",
      contextWindow: 128000,
      maxTokens: 4096,
      input: ["text", "image"],
    },
  ];

  const replaced = S.replacePatchNvidia(SAMPLE_PATCH, newModels);
  assert.ok(replaced, "replace should succeed");

  // Verify attributes preserved
  assert.match(replaced, /apiKeyEnv: NVIDIA_API_KEY/);
  assert.match(replaced, /streamIdleTimeoutMs: 900000/);
  assert.match(replaced, /baseURL: https:\/\/integrate\.api\.nvidia\.com\/v1/);

  // Verify other providers untouched
  assert.match(replaced, /openai:/);
  assert.match(replaced, /gpt-4o/);
  assert.match(replaced, /st:/);
  assert.match(replaced, /deepseek-v4-flash/);

  // Verify new models in place
  assert.match(replaced, /stepfun-ai\/step-5-preview/);
  assert.match(replaced, /contextWindow: 1000000/);
  assert.match(replaced, /maxTokens: 65536/);
  assert.match(replaced, /meta\/llama-3.2-11b-vision-instruct/);

  // Re-parse replaced text
  const reparsed = S.patchPiAi(replaced);
  const nv = reparsed.providers.find((p) => p.name === "nvidia");
  assert.equal(nv.models.length, 2);
  assert.equal(nv.models[0].id, "stepfun-ai/step-5-preview");
  assert.equal(nv.models[0].contextWindow, 1000000);
  assert.deepEqual(nv.models[1].input, ["text", "image"]);
});

test("replacePatchNvidia returns null when no nvidia provider", () => {
  const patchWithoutNv = `
- id: llm-pi-ai
  config:
    providers:
      openai:
        models:
          - id: gpt-4o
`;
  const result = S.replacePatchNvidia(patchWithoutNv, [{ id: "test" }]);
  assert.equal(result, null);
});

test("yamlScalar formats scalars appropriately", () => {
  assert.equal(S.yamlScalar("simple"), "simple");
  assert.equal(S.yamlScalar("key: value"), "'key: value'");
  assert.equal(S.yamlScalar(123), "123");
  assert.equal(S.yamlScalar("foo # bar"), "'foo # bar'");
});
