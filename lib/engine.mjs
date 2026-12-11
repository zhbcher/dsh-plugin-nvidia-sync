#!/usr/bin/env node
/**
 * dsh-plugin-nvidia-sync — 同步引擎（独立子进程 CLI）
 *
 * 用法：node engine.mjs <sync|status|health|config>
 *   sync    拉取 NVIDIA 模型列表 → 过滤非 chat 模型 → 并发探活与测速 → 阈值筛选 → 写回 profile cordis.patch.yml
 *   status  读取当前配置 + 生效模型状态
 *   health  检查 NVIDIA API Key 可用性
 *   config  读/写配置（JSON 参数）
 *
 * 输出统一为单行 JSON：{"ok":true,...} 或 {"ok":false,"error":"..."}
 */

import { readFileSync, writeFileSync, renameSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as S from "./sources.mjs";

const HOME = homedir();
const DSH_HOME = process.env.DSH_HOME || join(HOME, ".dsh");
const SETTINGS_PATH = process.env.NVIDIA_SYNC_SETTINGS || join(DSH_HOME, "settings.yaml");
const CREDENTIALS_PATH = join(DSH_HOME, ".credentials.yaml");
const CONFIG_PATH = process.env.NVIDIA_SYNC_CONFIG || join(DSH_HOME, "nvidia-sync.json");
const NVIDIA_BASE = "https://integrate.api.nvidia.com/v1";

const DEFAULT_CONFIG = {
  minTokensPerSec: 1,
  testRounds: 1,
  maxConcurrency: 6,
  testTimeoutMs: 12000,
  testRetries: 1,
  maxFailCount: 3,
  prompt: "ping",
  maxTokens: 16,
};

// ── 过滤规则：非对话模型直接排除 ───────────────────────────────────

const NON_CHAT_PATTERNS = [
  /embed/i,        // embed, embed-qa, nemoretriever-*-embed
  /clip/i,         // nvclip 多模态特征
  /reward/i,       // reward 打分模型
  /detector/i,     // video-detector
  /parse/i,        // 文档 OCR parse
];

function isChatCandidate(id) {
  return !NON_CHAT_PATTERNS.some((p) => p.test(id));
}

// ── 配置/状态持久化 ────────────────────────────────────────────────

function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function loadState() {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf-8"))?.state || {};
  } catch {
    return {};
  }
}

function persist(partial) {
  const cfg = loadConfig();
  const state = loadState();
  const full = { ...cfg, ...partial, state: partial.state || state };
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(full, null, 2));
  renameSync(tmp, CONFIG_PATH);
  return full;
}

function getNvidiaKey() {
  if (process.env.NVIDIA_API_KEY) return process.env.NVIDIA_API_KEY;
  try {
    const txt = readFileSync(CREDENTIALS_PATH, "utf-8");
    const m = txt.match(/NVIDIA_API_KEY:\s*["']?([^\s"']+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// ── 官方模型规格已知字典（权威） ────────────────────────────────────

const KNOWN_CONTEXT = {
  "google/diffusiongemma-26b-a4b-it": 250000,
  "meta/llama-3.2-11b-vision-instruct": 128000,
  "meta/llama-3.2-90b-vision-instruct": 128000,
  "meta/muse-glimmer-30b": 131072,
  "nvidia/ising-calibration-1.5-31b": 262144,
  "nvidia/llama-3.1-nemoguard-8b-content-safety": 128000,
  "nvidia/llama-3.1-nemotron-safety-guard-8b-v3": 128000,
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning": 256000,
  "nvidia/nemotron-3-super-120b-a12b": 262144,
  "nvidia/nemotron-3-ultra-550b-a55b": 1000000,
  "nvidia/nemotron-3.5-content-safety": 128000,
  "nvidia/nemotron-3.5-lightning-30b-a3b": 262144,
  "nvidia/nemotron-3.5-super-vl-120b-a12b": 262144,
  "nvidia/riva-translate-4b-instruct": 128000,
  "nvidia/riva-translate-4b-instruct-v2": 128000,
  "openai/gpt-oss-20b": 131072,
  "poolside/laguna-xs-2.1": 262144,
  "minimaxai/minimax-m3.1-flash": 262144, // NVIDIA 官方规范为 256K (262,144)；MiniMax 原生架构支持 1M (1,048,576)
  "mistralai/mistral-large-4-1t-a52b": 128000,
  "nvidia/nemotron-3.5-bolt-e4b": 128000,
  "stepfun-ai/step-5-preview": 1000000,
  "deepseek-ai/deepseek-v4.1-flash": 1000000,
  "z-ai/glm-5.3": 131072,
  "z-ai/glm-5.3-flash": 131072,
};

const KNOWN_MAX_TOKENS = {
  "google/diffusiongemma-26b-a4b-it": 32768,
  "meta/llama-3.2-11b-vision-instruct": 4096,
  "meta/muse-glimmer-30b": 131072,
  "nvidia/ising-calibration-1.5-31b": 65536,
  "nvidia/llama-3.1-nemoguard-8b-content-safety": 4096,
  "nvidia/llama-3.1-nemotron-safety-guard-8b-v3": 4096,
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning": 65536,
  "nvidia/nemotron-3-super-120b-a12b": 262144,
  "nvidia/nemotron-3-ultra-550b-a55b": 65536,
  "nvidia/nemotron-3.5-content-safety": 8192,
  "nvidia/nemotron-3.5-lightning-30b-a3b": 262144,
  "nvidia/nemotron-3.5-super-vl-120b-a12b": 65536,
  "nvidia/riva-translate-4b-instruct": 4096,
  "nvidia/riva-translate-4b-instruct-v2": 4096,
  "openai/gpt-oss-20b": 32768,
  "poolside/laguna-xs-2.1": 16384,
  "minimaxai/minimax-m3.1-flash": 16384, // NVIDIA NIM 官方参数 16K
  "mistralai/mistral-large-4-1t-a52b": 32768,
  "nvidia/nemotron-3.5-bolt-e4b": 32000,
  "stepfun-ai/step-5-preview": 65536,
  "deepseek-ai/deepseek-v4.1-flash": 131072,
  "z-ai/glm-5.3": 8192,
  "z-ai/glm-5.3-flash": 8192,
};

const KNOWN_MODAL = {
  "google/diffusiongemma-26b-a4b-it": ["text", "image"],
  "meta/llama-3.2-11b-vision-instruct": ["text", "image"],
  "meta/llama-3.2-90b-vision-instruct": ["text", "image"],
  "meta/muse-glimmer-30b": ["text", "image"],
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning": ["text", "image"],
  "nvidia/nemotron-3.5-content-safety": ["text", "image"],
  "nvidia/nemotron-3.5-super-vl-120b-a12b": ["text", "image"],
  "minimaxai/minimax-m3.1-flash": ["text", "image"], // 支持多模态 (Image, Video)
};

const DEFAULT_CONTEXT_WINDOW = 128000;
const MAX_TOKENS_CAP = 131072;

/**
 * 从英伟达官方模型主页（build.nvidia.com）动态解析其实际配置规格：
 * 提取 contextLength 和 inputModalities。
 */
async function fetchNvidiaModelPageSpec(modelId) {
  try {
    const r = await fetch(`https://build.nvidia.com/${modelId}`, {
      headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const html = await r.text();
    const mCtx = html.match(/contextLength\\*":\s*(\d+)/i);
    const mMod = html.match(/inputModalities\\*":\s*\[(.*?)\]/i);
    let input = null;
    if (mMod) {
      const parsed = mMod[1].split(",").map((s) => s.replace(/[^a-zA-Z]/g, "").toLowerCase()).filter(Boolean);
      input = parsed.includes("image") ? ["text", "image"] : ["text"];
    }
    const contextLength = mCtx ? parseInt(mCtx[1], 10) : null;
    if (contextLength || input) {
      return { contextLength, input };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 确定上下文大小：
 * 1. 优先采用英伟达网站公布的实际规格（contextLength）
 * 2. 若英伟达网站未公布或解析不到，则采用模型官网/原厂权威字典（KNOWN_CONTEXT）
 * 3. 再次回退查询 OpenRouter 全网模型元数据表
 * 4. 默认兜底
 */
function resolveContext(modelId, nvSpec, orTable) {
  if (nvSpec && nvSpec.contextLength && nvSpec.contextLength > 0) {
    return nvSpec.contextLength;
  }
  if (KNOWN_CONTEXT[modelId]) return KNOWN_CONTEXT[modelId];
  const entry = orTable && orTable[modelId];
  if (entry && entry.context_length) return entry.context_length;
  return DEFAULT_CONTEXT_WINDOW;
}

function resolveMaxTokens(modelId, ctx) {
  if (KNOWN_MAX_TOKENS[modelId]) return KNOWN_MAX_TOKENS[modelId];
  if (!ctx || ctx <= 0) return 8192;
  if (ctx >= 1000000) return 65536;
  return Math.min(MAX_TOKENS_CAP, Math.max(4096, Math.floor(ctx / 4)));
}

/**
 * 确定模态：
 * 1. 优先采用英伟达网站公布的实际模态（inputModalities）
 * 2. 若英伟达网站未公布，则采用模型官网/原厂权威字典（KNOWN_MODAL）
 * 3. 再次回退查询 OpenRouter 全网模型元数据表
 * 4. 默认纯文本
 */
function resolveModal(modelId, nvSpec, orTable) {
  if (nvSpec && Array.isArray(nvSpec.input) && nvSpec.input.length > 0) {
    return nvSpec.input;
  }
  if (KNOWN_MODAL[modelId] && KNOWN_MODAL[modelId].length) {
    return KNOWN_MODAL[modelId];
  }
  const entry = orTable && orTable[modelId];
  if (entry && Array.isArray(entry.modalities) && entry.modalities.length) {
    return entry.modalities.includes("image") ? ["text", "image"] : ["text"];
  }
  return ["text"];
}

// ── OpenRouter 辅助元数据表 ─────────────────────────────────────────

const OR_MODELS_URL = "https://openrouter.ai/api/v1/models";

async function fetchOrModelTable() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch(OR_MODELS_URL, { signal: ctrl.signal });
      if (!r.ok) return {};
      const d = await r.json();
      const table = {};
      for (const m of d.data || []) {
        const mods = m.architecture?.input_modalities;
        const ctx = m.context_length;
        if ((Array.isArray(mods) && mods.length) || ctx) {
          table[m.id] = {
            modalities: Array.isArray(mods) ? mods : undefined,
            context_length: ctx || undefined,
          };
        }
      }
      return table;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return {};
  }
}

// ── NVIDIA API ─────────────────────────────────────────────────────

async function fetchNvidiaModels(apiKey) {
  const r = await fetch(`${NVIDIA_BASE}/models`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`NVIDIA /models HTTP ${r.status}`);
  return r.json();
}

async function speedTestOnce(apiKey, modelId, cfg) {
  const t0 = Date.now();
  try {
    const r = await fetch(`${NVIDIA_BASE}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: cfg.prompt || "ping" }],
        max_tokens: cfg.maxTokens || 16,
      }),
      signal: AbortSignal.timeout(cfg.testTimeoutMs || 12000),
    });
    const elapsedMs = Date.now() - t0;
    const body = await r.text();

    if (r.status === 404 || r.status === 410) {
      return { ok: false, gone: true, status: r.status, error: `HTTP ${r.status} (model offline)` };
    }
    if (!r.ok) {
      return { ok: false, status: r.status, error: `HTTP ${r.status}: ${body.slice(0, 80)}` };
    }

    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {}

    const usage = parsed.usage || {};
    const choice = parsed.choices?.[0]?.message || {};
    // 支持 reasoning 模型 tokens 统计
    const tokens = usage.completion_tokens || usage.total_tokens || (choice.content || choice.reasoning_content ? 16 : 1);
    const elapsedSec = elapsedMs / 1000 || 0.001;
    const tps = Math.round(tokens / elapsedSec);

    return { ok: true, status: 200, tokensPerSec: tps, ms: elapsedMs };
  } catch (e) {
    const isTimeout = e?.name === "TimeoutError" || String(e?.message).includes("timeout");
    return {
      ok: false,
      timeout: isTimeout,
      error: isTimeout ? `timeout ${cfg.testTimeoutMs || 12000}ms` : String(e?.message || e),
    };
  }
}

async function speedTestModel(apiKey, modelId, cfg) {
  const rounds = [];
  const failures = [];
  const totalRounds = Math.max(1, cfg.testRounds || 1);

  for (let round = 0; round < totalRounds; round++) {
    let attempt = 0;
    let res = null;
    const maxRetries = cfg.testRetries ?? 1;
    while (attempt <= maxRetries && !res?.ok) {
      res = await speedTestOnce(apiKey, modelId, cfg);
      if (res.ok) {
        rounds.push(res.tokensPerSec);
        break;
      }
      // 404/410 直接下线，绝不重试浪费时间
      if (res.gone) {
        return { ok: false, gone: true, error: res.error, rounds: [] };
      }
      failures.push(res.error);
      attempt++;
      if (attempt <= maxRetries) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
  }

  if (rounds.length === 0) {
    return { ok: false, error: failures[failures.length - 1] || "failed", rounds };
  }
  const avg = rounds.reduce((a, b) => a + b, 0) / rounds.length;
  return { ok: true, avgTokensPerSec: Math.round(avg), rounds };
}

async function mapConcurrent(items, concurrency, fn, onProgress) {
  const results = new Array(items.length);
  let idx = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
      done++;
      if (onProgress) onProgress(done, items.length, items[i], results[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

function recordResult(cfg, modelId, passed, gone = false, tokensPerSec = null, latencyMs = null) {
  const state = loadState();
  const prev = state[modelId] || { failCount: 0 };
  if (passed) {
    state[modelId] = {
      ...prev,
      failCount: 0,
      lastOkAt: Date.now(),
      offline: false,
      tokensPerSec: tokensPerSec || prev.tokensPerSec || null,
      latencyMs: latencyMs || prev.latencyMs || null,
    };
  } else {
    const failCount = gone ? cfg.maxFailCount : (prev.failCount || 0) + 1;
    state[modelId] = {
      ...prev,
      failCount,
      lastFailAt: Date.now(),
      offline: gone || failCount >= cfg.maxFailCount,
    };
  }
  persist({ state });
  return state[modelId];
}

// ── 核心命令 ───────────────────────────────────────────────────────

async function cmdSync() {
  const cfg = loadConfig();
  const apiKey = getNvidiaKey();
  if (!apiKey) {
    return { ok: false, error: "NVIDIA_API_KEY 未配置（~/.dsh/.credentials.yaml 或环境变量）" };
  }

  let data;
  try {
    data = await fetchNvidiaModels(apiKey);
  } catch (e) {
    return { ok: false, error: `拉取 NVIDIA 模型列表失败: ${e.message}` };
  }

  const all = (data.data || []).filter((m) => m && m.id);
  // 前置过滤：排除非对话类模型（embedding、clip、detector、reward、parse 等）
  const candidates = all.filter((m) => isChatCandidate(m.id));

  // 异步获取 OpenRouter 模态表辅助
  const orTable = await fetchOrModelTable();

  // 并发探活与测速
  const tested = await mapConcurrent(
    candidates,
    cfg.maxConcurrency || 6,
    async (m) => {
      const result = await speedTestModel(apiKey, m.id, cfg);
      return { model: m, ...result };
    },
    (done, total, currentModel, currentResult) => {
      try {
        const state = loadState();
        const cfgNow = loadConfig();
        const sp = cfgNow.syncInProgress || {};
        const full = {
          ...cfgNow,
          syncInProgress: {
            ...sp,
            progress: {
              done,
              total,
              current: Number((done / total).toFixed(3)),
              currentModel: currentModel?.id || "",
              lastStatus: currentResult?.ok ? "ok" : "fail",
            },
          },
          state,
        };
        const tmp = `${CONFIG_PATH}.tmp-${process.pid}`;
        writeFileSync(tmp, JSON.stringify(full, null, 2));
        renameSync(tmp, CONFIG_PATH);
      } catch {}
    },
  );

  const qualified = [];
  const rejected = [];
  const offline = [];

  // 并发拉取达标模型的英伟达官方页面实际规格（优先英伟达参数，再原厂参数，再 OpenRouter 兜底）
  const passing = tested.filter((t) => t.ok && t.avgTokensPerSec >= cfg.minTokensPerSec);
  const nvSpecs = await Promise.all(
    passing.map(async (t) => {
      const spec = await fetchNvidiaModelPageSpec(t.model.id);
      return [t.model.id, spec];
    })
  );
  const nvSpecMap = new Map(nvSpecs);

  for (const t of tested) {
    const id = t.model.id;
    if (t.ok && t.avgTokensPerSec >= cfg.minTokensPerSec) {
      const nvSpec = nvSpecMap.get(id);
      const ctx = resolveContext(id, nvSpec, orTable);
      qualified.push({
        id,
        name: t.model.name || id,
        contextWindow: ctx,
        maxTokens: resolveMaxTokens(id, ctx),
        input: resolveModal(id, nvSpec, orTable),
        tokensPerSec: t.avgTokensPerSec,
      });
      recordResult(cfg, id, true, false, t.avgTokensPerSec);
    } else {
      const st = recordResult(cfg, id, false, !!t.gone);
      if (st.offline) offline.push(id);
      else rejected.push(id);
    }
  }

  // 写回配置源：同时写回 profiles/*/cordis.patch.yml（及 settings.yaml）
  let writtenFiles = [];
  let writeWarnings = [];
  if (qualified.length > 0) {
    const sources = S.resolveSources(SETTINGS_PATH);
    const plan = S.planWrites(sources, qualified, (p) => readFileSync(p, "utf-8"));
    writeWarnings = plan.warnings;
    for (const w of plan.writes) {
      try {
        // 写前自动备份一次（.bak）
        copyFileSync(w.path, `${w.path}.bak`);
        writeFileSync(w.path, w.text, "utf-8");
        writtenFiles.push(w.path);
      } catch (e) {
        writeWarnings.push(`${w.path}: 写入失败（${e.message}）`);
      }
    }
  }

  persist({
    lastRunAt: Date.now(),
    syncInProgress: {
      finishedAt: Date.now(),
      result: {
        ok: true,
        total: all.length,
        candidates: candidates.length,
        qualified: qualified.map((m) => m.id),
        rejected,
        offline,
        written: writtenFiles.length > 0,
        writtenFiles,
      },
    },
  });

  return {
    ok: true,
    total: all.length,
    candidates: candidates.length,
    qualified: qualified.map((m) => m.id),
    qualifiedDetails: qualified,
    rejected,
    offline,
    written: writtenFiles.length > 0,
    writtenFiles,
    warnings: writeWarnings,
    minTokensPerSec: cfg.minTokensPerSec,
    testedAt: Date.now(),
    state: loadState(),
  };
}

function getModelCapability(id, input = []) {
  const isVision = Array.isArray(input) && input.includes("image");
  if (/guard|safety/i.test(id)) return "安全风控";
  if (/reason|ultra|super-120b|step-5/i.test(id)) return isVision ? "识图·深度推理" : "深度推理·长文本";
  if (isVision) return "多模态识图";
  if (/code|starcoder/i.test(id)) return "代码专家";
  if (/translate/i.test(id)) return "多语翻译";
  return "通用对话";
}

async function cmdStatus() {
  const cfg = loadConfig();
  const state = loadState();
  const sources = S.resolveSources(SETTINGS_PATH);
  const all = S.readAll(sources, (p) => readFileSync(p, "utf-8"));

  return {
    ok: true,
    config: cfg,
    state,
    nvidiaModels: all.models.map((m) => m.id),
    modelsDetail: all.models.map((m) => ({
      ...m,
      tokensPerSec: state[m.id]?.tokensPerSec || null,
      capability: getModelCapability(m.id, m.input),
    })),
    primarySource: all.primary?.path || null,
    sources: sources.map((s) => ({ kind: s.kind, path: s.path })),
    lastRun: cfg.lastRunAt || null,
    syncInProgress: cfg.syncInProgress || null,
  };
}

async function cmdHealth() {
  const key = getNvidiaKey();
  if (!key) return { ok: false, error: "NVIDIA_API_KEY 未配置" };
  try {
    await fetchNvidiaModels(key);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function cmdConfig(arg) {
  if (!arg) return { ok: true, config: loadConfig() };
  try {
    const patch = JSON.parse(arg);
    const cfg = { ...loadConfig(), ...patch };
    persist(cfg);
    return { ok: true, config: cfg };
  } catch (e) {
    return { ok: false, error: `配置解析失败: ${e.message}` };
  }
}

// ── 入口 ────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const sub = args[0] || "status";
try {
  let result;
  if (sub === "sync") result = await cmdSync();
  else if (sub === "status") result = await cmdStatus();
  else if (sub === "health") result = await cmdHealth();
  else if (sub === "config") result = await cmdConfig(args[1]);
  else result = { ok: false, error: `未知命令: ${sub}` };
  process.stdout.write(JSON.stringify(result));
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(e?.message || e) }));
}
