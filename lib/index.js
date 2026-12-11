/**
 * dsh-plugin-nvidia-sync — 插件宿主
 *
 * 架构（与 openrouter-sync 一致）：同步逻辑在独立子进程 engine.mjs 中执行
 * （spawn node engine.mjs sync），插件进程只负责：
 *   1. REST API 路由（/api/nvidia-sync/*）
 *   2. 每日定时触发（自研 setTimeout，北京时间）
 *   3. 手动同步时 spawn 引擎子进程并回传结果
 *
 * 隔离收益：同步测速（大量 fetch）在子进程运行，不占用 DSH 主进程。
 */

import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const name = "dsh-plugin-nvidia-sync";
// 只注入 webServer；logger 用 ctx.logger?.() 安全访问；定时用自研 setTimeout。
export const inject = ["webServer"];

const HOME = homedir();
const DSH_HOME = process.env.DSH_HOME || join(HOME, ".dsh");
const ENGINE_PATH = join(__dirname, "engine.mjs");
const CONFIG_PATH = join(DSH_HOME, "nvidia-sync.json");

/** 北京时间 = UTC+8，无夏令时，固定偏移。 */
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const BJ_OFFSET_MS = 8 * HOUR_MS;

function nextBjRunDelayMs(nowMs, hourBJ = 0) {
  const bjNow = nowMs + BJ_OFFSET_MS;
  const bjDayStart = Math.floor(bjNow / DAY_MS) * DAY_MS;
  let targetUtcMs = bjDayStart + hourBJ * HOUR_MS - BJ_OFFSET_MS;
  if (targetUtcMs <= nowMs + 30_000) targetUtcMs += DAY_MS;
  return targetUtcMs - nowMs;
}

/**
 * 距下一个「北京时间 周一 hourBJ 点」的毫秒数（每周一次，北京时间）。
 * 北京周一 02:00 = UTC 周日 18:00。用 Date.UTC 计算目标时刻再判断是否已过。
 */
function nextBjMondayRunMs(nowMs, hourBJ = 2) {
  const utcNow = nowMs;
  const d = new Date(utcNow);
  const utcDay = d.getUTCDay(); // 0=周日
  // 目标：本周日 18:00 UTC（= 北京周一 02:00）。若今天已是周一或更晚，目标为下周。
  // daysUntilSundayTarget：0=今天周日，1=明天周一，…6=下周六。周一(1) 距周日 = 6 → 下周日
  let daysUntilSunday = (7 - utcDay) % 7;
  // 若今天是周日且已过 18:00 UTC，或今天是周一及以后，目标应为下周日
  if (utcDay === 0) {
    // 今天周日：目标今天 18:00 UTC；已过则下周日
    const todayTarget = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 18, 0, 0);
    if (todayTarget <= utcNow + 30_000) daysUntilSunday = 7;
    else daysUntilSunday = 0;
  }
  const targetUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysUntilSunday, 18, 0, 0);
  if (targetUtc <= utcNow + 30_000) {
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysUntilSunday + 7, 18, 0, 0) - utcNow;
  }
  return targetUtc - utcNow;
}

// ── 配置读取（宿主侧）───────────────────────────────────────────────

function loadConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) || {};
  } catch {
    return {};
  }
}

function saveConfig(partial) {
  const cfg = { ...loadConfig(), ...partial };
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  renameSync(tmp, CONFIG_PATH);
  return cfg;
}

// ── 引擎子进程执行 ──────────────────────────────────────────────────

/**
 * spawn engine.mjs 执行命令，返回解析后的 JSON 结果。
 * @param {string[]} args - 如 ["sync"] / ["status"] / ["health"] / ["config", json]
 * @param {number} timeoutMs - 超时
 */
function runEngine(args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENGINE_PATH, ...args], {
      env: { ...process.env, DSH_HOME },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ ok: false, error: `engine 超时（${timeoutMs}ms）` });
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(stdout.trim().split("\n").pop() || "{}");
        resolve(parsed);
      } catch {
        resolve({ ok: false, error: stderr.trim() || `engine 退出码 ${code}` });
      }
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: String(e?.message || e) });
    });
  });
}

/** 标记同步进行中（写进配置，前端可轮询）。 */
function setSyncState(field, value) {
  const cfg = loadConfig();
  cfg[field] = value;
  saveConfig(cfg);
}

/**
 * 异步 spawn 同步引擎（不等待）：HTTP 立即返回，同步在后台子进程跑。
 * 完成后把结果写进配置（syncResult），前端轮询 /status 读取。
 */
function spawnSyncBackground(ctx) {
  // 防止重复触发：只有在未完成且未超时（5分钟）时才拦截
  const currentSync = loadConfig().syncInProgress;
  if (currentSync && !currentSync.finishedAt && Date.now() - (currentSync.startedAt || 0) < 300000) {
    return { ok: false, error: "同步已在后台运行中，请稍候…" };
  }
  setSyncState("syncInProgress", { startedAt: Date.now(), finishedAt: null, result: null });

  const child = spawn(process.execPath, [ENGINE_PATH, "sync"], {
    env: { ...process.env, DSH_HOME },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // 脱离父进程，即使 DSH 重启同步也继续
  });
  child.unref();
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += String(d)));
  child.stderr.on("data", (d) => (stderr += String(d)));
  child.on("close", (code) => {
    let result;
    try {
      result = JSON.parse(stdout.trim().split("\n").pop() || "{}");
    } catch {
      result = { ok: false, error: stderr.trim() || `engine 退出码 ${code}` };
    }
    setSyncState("syncInProgress", { finishedAt: Date.now(), result });
    const logger = ctx?.logger?.(name) || console;
    logger.info(`NVIDIA 同步完成: ${result.ok ? `达标 ${(result.qualified || []).length} 个` : result.error}`);
  });
  child.on("error", (e) => {
    setSyncState("syncInProgress", { finishedAt: Date.now(), result: { ok: false, error: String(e?.message || e) } });
  });
  return { ok: true, started: true };
}

// ── HTTP 工具与鉴权 ────────────────────────────────────────────────

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(value));
}

async function readJsonBody(req) {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  if (!raw || !raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function isPrivateIPv4(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function isLocalRequest(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (fwd) return isPrivateIPv4(fwd.split(",")[0].trim());
  const real = req.headers["x-real-ip"];
  if (real) return isPrivateIPv4(String(real).trim());
  let ra = req.socket?.remoteAddress ?? "";
  if (ra.startsWith("::ffff:")) ra = ra.slice(7);
  return ra === "::1" || ra.startsWith("fe80:") || isPrivateIPv4(ra);
}

const PUBLIC_WEB_SESSIONS_FILE = join(DSH_HOME, "public-web-sessions.json");

function hasPublicWebSession(req) {
  const raw = req.headers.cookie ?? "";
  const m = /(?:^|;\s*)dsh_public_session=([^;]+)/.exec(raw);
  if (!m) return false;
  try {
    const sessions = JSON.parse(readFileSync(PUBLIC_WEB_SESSIONS_FILE, "utf-8"));
    const s = sessions[m[1]];
    return !!s && typeof s.expiresAt === "number" && s.expiresAt > Date.now();
  } catch {
    return false;
  }
}

function hasValidAuthSession(req, ctx) {
  // 1. DSH 原生连接服务准入（已通过 BrowserAuth 签名校验或 API 认证）
  try {
    const conn = typeof ctx?.get === "function" ? ctx.get("connection") : null;
    if (conn && typeof conn.requestRejection === "function") {
      const rej = conn.requestRejection(req);
      if (rej === void 0) return true;
    }
  } catch {}

  const raw = String(req.headers?.cookie ?? "");
  if (!raw) return false;

  // 2. DSH 原生 BrowserAuth Cookie 签名凭据 (dsh-auth-*)
  if (/(?:^|;\s*)dsh-auth-[\w-]+=[^;]+/.test(raw)) return true;

  // 3. Webroad PIN 认证 Cookie (dsh_webroad_token)
  if (/(?:^|;\s*)dsh_webroad_token=[a-f0-9]{32,64}/i.test(raw)) return true;

  // 4. 兼容遗留 public-web 会话
  return hasPublicWebSession(req);
}

/** 本机/局域网/Tailscale 直连，或持有效登录认证会话。 */
function isAuthorizedRequest(req, ctx) {
  return isLocalRequest(req) || hasValidAuthSession(req, ctx);
}

// ── apply 入口 ──────────────────────────────────────────────────────

export function apply(ctx) {
  const logger = ctx.logger?.(name) || console;

  // REST API
  if (ctx.webServer) {
    ctx.webServer.register({
      kind: "exact",
      path: "/api/nvidia-sync/status",
      handler: async (req, res) => {
        if (!isAuthorizedRequest(req, ctx)) return json(res, 403, { ok: false, error: "auth-required" });
        try {
          const engine = await runEngine(["status"], 15000);
          const syncState = loadConfig().syncInProgress || null;
          return json(res, 200, { ok: true, ...engine, syncInProgress: syncState });
        } catch (e) {
          return json(res, 500, { ok: false, error: String(e) });
        }
      },
    });

    ctx.webServer.register({
      kind: "exact",
      path: "/api/nvidia-sync/sync",
      handler: async (req, res) => {
        if (!isAuthorizedRequest(req, ctx)) return json(res, 403, { ok: false, error: "auth-required" });
        if ((req.method ?? "GET") !== "POST") return json(res, 405, { ok: false, error: "method-not-allowed" });
        try {
          // 异步触发：立即返回，同步在后台子进程跑（83 模型测速可能 10-30 分钟）
          const r = spawnSyncBackground(ctx);
          return json(res, 200, r);
        } catch (e) {
          return json(res, 500, { ok: false, error: String(e) });
        }
      },
    });

    ctx.webServer.register({
      kind: "exact",
      path: "/api/nvidia-sync/config",
      handler: async (req, res) => {
        if (!isAuthorizedRequest(req, ctx)) return json(res, 403, { ok: false, error: "auth-required" });
        try {
          const method = req.method ?? "GET";
          if (method === "GET") {
            const r = await runEngine(["config"], 15000);
            return json(res, 200, { ok: true, config: r.config || {} });
          }
          if (method === "POST") {
            const body = await readJsonBody(req);
            const r = await runEngine(["config", JSON.stringify(body)], 15000);
            return json(res, 200, { ok: true, config: r.config || {} });
          }
          return json(res, 405, { ok: false, error: "method-not-allowed" });
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e) });
        }
      },
    });

    ctx.webServer.register({
      kind: "exact",
      path: "/api/nvidia-sync/health",
      handler: async (req, res) => {
        if (!isAuthorizedRequest(req, ctx)) return json(res, 403, { ok: false, error: "auth-required" });
        try {
          return json(res, 200, await runEngine(["health"], 30000));
        } catch (e) {
          return json(res, 500, { ok: false, error: String(e) });
        }
      },
    });
  }

  // 每周同步（北京时间周一 syncHourBJ 点）——自研 setTimeout，不依赖 scheduler
  const cfg = loadConfig();
  if (cfg.dailySync) {
    let timer = null;
    const scheduleNext = () => {
      const delay = nextBjMondayRunMs(Date.now(), cfg.syncHourBJ || 2);
      if (timer) clearTimeout(timer);
      timer = setTimeout(async () => {
        logger.info("每周定时同步触发（周一凌晨执行）");
        const r = await runEngine(["sync"], 600000);
        logger.info(`定时同步完成: ${r.ok ? `达标 ${(r.qualified || []).length} 个` : r.error}`);
        scheduleNext();
      }, delay);
    };
    scheduleNext();
    ctx.effect?.(() => () => clearTimeout(timer), "nvidia-sync: weekly timer");
  }

  logger.info("dsh-plugin-nvidia-sync 已加载（独立引擎架构，每周一同步）");
}
