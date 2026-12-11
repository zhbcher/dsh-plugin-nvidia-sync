import { test } from "node:test";
import assert from "node:assert/strict";

test("NVIDIA build specifications regex matches contextLength and inputModalities", () => {
  const sampleHtml = `
    "specifications":{"contextLength":262144,"parameters":220490854016,"inputModalities":["Text","Image","Video"],"outputModalities":["Text"]}
  `;
  const mCtx = sampleHtml.match(/contextLength\\*":\s*(\d+)/i);
  const mMod = sampleHtml.match(/inputModalities\\*":\s*\[(.*?)\]/i);
  assert.ok(mCtx);
  assert.equal(parseInt(mCtx[1], 10), 262144);
  assert.ok(mMod);
  const parsed = mMod[1].split(",").map((s) => s.replace(/[^a-zA-Z]/g, "").toLowerCase()).filter(Boolean);
  assert.deepEqual(parsed, ["text", "image", "video"]);
  const input = parsed.includes("image") ? ["text", "image"] : ["text"];
  assert.deepEqual(input, ["text", "image"]);
});
