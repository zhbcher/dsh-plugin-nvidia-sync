/**
 * sources.mjs — NVIDIA 模型配置源解析与写回（零依赖）
 *
 * 背景：DSH 新版（桌面 App / 新 web）把模型配置从 `~/.dsh/settings.yaml`
 * 迁到了 profile 的 `cordis.patch.yml`。
 * 本模块同时支持新旧两种源：
 *   1. patch: ~/.dsh/profiles/<name>/cordis.patch.yml（新版核心真源，web / desktop）
 *   2. settings: ~/.dsh/settings.yaml（旧版存根/兼容）
 *
 * 读：获取当前生效的 nvidia provider 模型列表；
 * 写：外科手术式精准替换 nvidia 节点的 models 列表，保持 yaml 原缩进与注释，写前自动备份。
 */

import { existsSync, readdirSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PROFILES_ROOT =
  process.env.NVIDIA_SYNC_PROFILES || join(homedir(), ".dsh", "profiles");

const MAX_ENTRY_HEAD_INDENT = 4;

export function ls(l) {
  const m = l.match(/^(\s*)/);
  return m ? m[1].length : 0;
}

export function uq(v) {
  v = v.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

export function sc(v) {
  v = uq(v);
  if (/^-?\d+$/.test(v)) return +v;
  if (/^-?\d+\.\d+$/.test(v)) return +v;
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null" || v === "~") return null;
  return v;
}

export function yamlScalar(v, quote = "'") {
  const s = String(v);
  if (!s) return quote === '"' ? '""' : "''";
  const plainOk =
    /^[A-Za-z0-9_(]/.test(s) &&
    s === s.trim() &&
    !/: /.test(s) &&
    !/:$/.test(s) &&
    !/\s#/.test(s) &&
    !/["'`]/.test(s) &&
    !/[[\]{},]/.test(s);
  if (plainOk) return s;
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  return quote === '"' ? JSON.stringify(s) : `'${s.replace(/'/g, "''")}'`;
}

// ── cordis.patch.yml 解析与块定位 ─────────────────────────────────────

export function entryBlocks(text) {
  const L = text.split("\n");
  const heads = [];
  for (let i = 0; i < L.length; i++) {
    const raw = L[i];
    const tr = raw.trim();
    if (!tr || tr.startsWith("#")) continue;
    const ind = ls(raw);
    if (ind > MAX_ENTRY_HEAD_INDENT) continue;
    const m = tr.match(/^-\s+id:\s*(["']?)([\w.-]+)\1\s*$/);
    if (m) heads.push({ id: m[2], line: i, dash: ind, start: i });
  }
  const out = [];
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i];
    let end = L.length;
    for (let j = h.start + 1; j < L.length; j++) {
      const raw = L[j];
      const tr = raw.trim();
      if (!tr || tr.startsWith("#")) continue;
      const ind = ls(raw);
      if (ind < h.dash) { end = j; break; }
      if (ind === h.dash && /^-\s+(\S)/.test(tr)) { end = j; break; }
    }
    out.push({ id: h.id, dash: h.dash, start: h.start, end });
  }
  return out;
}

function findKeyLine(L, from, to, key, minIndent) {
  const re = new RegExp(`^(\\s*)${key}:\\s*$`);
  for (let i = from; i < to; i++) {
    const raw = L[i];
    const tr = raw.trim();
    if (!tr || tr.startsWith("#")) continue;
    const m = raw.match(re);
    if (m && m[1].length > minIndent) return { line: i, indent: m[1].length };
  }
  return null;
}

function readListBlock(L, from, to, keyIndent) {
  let itemIndent = null;
  let start = from;
  for (let i = from; i < to; i++) {
    const tr = L[i].trim();
    if (!tr || tr.startsWith("#")) continue;
    const ind = ls(L[i]);
    if (ind < keyIndent) return { start: from, end: from, itemIndent: null };
    if (!/^-(\s|$)/.test(tr)) return { start: from, end: from, itemIndent: null };
    itemIndent = ind;
    start = i;
    break;
  }
  if (itemIndent === null) return { start: from, end: from, itemIndent: null };
  let end = start + 1;
  for (; end < to; end++) {
    const tr = L[end].trim();
    if (!tr || tr.startsWith("#")) continue;
    const ind = ls(L[end]);
    if (ind < itemIndent) break;
    if (ind === itemIndent && !/^-(\s|$)/.test(tr)) break;
  }
  return { start, end, itemIndent };
}

function parsePatchItem(lines) {
  const out = {};
  let key = null;
  for (const raw of lines) {
    const tr = raw.trim();
    const dm = tr.match(/^-\s*(.*)$/);
    if (dm) {
      const rest = dm[1];
      const km = rest.match(/^([\w.-]+):\s*(.*)$/);
      if (km) {
        key = km[1];
        if (key === "input") out.input = [];
        else out[key] = sc(km[2]);
      } else if (key === "input") {
        out.input.push(sc(rest));
      }
      continue;
    }
    const km = tr.match(/^([\w.-]+):\s*(.*)$/);
    if (km) {
      key = km[1];
      if (key === "input") {
        const v = km[2];
        try { out.input = v.startsWith("[") ? JSON.parse(v) : []; }
        catch { out.input = []; }
        if (!Array.isArray(out.input)) out.input = [];
      } else {
        out[key] = sc(km[2]);
      }
    }
  }
  if (Array.isArray(out.input) && !out.input.length) delete out.input;
  return out;
}

export function patchPiAi(text) {
  const L = text.split("\n");
  const blk = entryBlocks(text).find((b) => b.id === "llm-pi-ai");
  if (!blk) return null;
  const cfg = findKeyLine(L, blk.start + 1, blk.end, "config", blk.dash);
  if (!cfg) return null;
  const prov = findKeyLine(L, cfg.line + 1, blk.end, "providers", cfg.indent);
  if (!prov) return null;
  const heads = [];
  for (let i = prov.line + 1; i < blk.end; i++) {
    const tr = L[i].trim();
    if (!tr || tr.startsWith("#")) continue;
    const ind = ls(L[i]);
    if (ind <= prov.indent) break;
    const m = tr.match(/^([\w.-]+):\s*$/);
    if (m) heads.push({ name: m[1], indent: ind, line: i });
  }
  if (!heads.length) return null;
  const op = Math.min(...heads.map((h) => h.indent));
  const providers = [];
  for (const h of heads) {
    if (h.indent !== op) continue;
    let end = blk.end;
    for (let i = h.line + 1; i < blk.end; i++) {
      const tr = L[i].trim();
      if (!tr || tr.startsWith("#")) continue;
      if (ls(L[i]) <= op) { end = i; break; }
    }
    const entry = { name: h.name, label: null, models: [] };
    const mk = findKeyLine(L, h.line + 1, end, "models", h.indent);
    if (mk) {
      const list = readListBlock(L, mk.line + 1, end, mk.indent);
      for (let i = list.start; i < list.end; i++) {
        const tr = L[i].trim();
        if (!tr || tr.startsWith("#")) continue;
        if (ls(L[i]) === list.itemIndent && /^-(\s|$)/.test(tr)) {
          const lines = [L[i]];
          for (let j = i + 1; j < list.end; j++) {
            const t2 = L[j].trim();
            if (!t2 || t2.startsWith("#")) continue;
            if (ls(L[j]) <= list.itemIndent) break;
            lines.push(L[j]);
          }
          entry.models.push(parsePatchItem(lines));
        }
      }
    }
    providers.push(entry);
  }
  return { providers };
}

export function detectBlockStyle(oldLines) {
  let nestedOffset = 0;
  let dq = 0, sq = 0;
  for (let i = 0; i < oldLines.length; i++) {
    const raw = oldLines[i];
    const tr = raw.trim();
    if (/^input:\s*$/.test(tr) && i + 1 < oldLines.length) {
      const nextRaw = oldLines[i + 1];
      if (/^\s*-\s+/.test(nextRaw)) {
        nestedOffset = Math.max(0, ls(nextRaw) - ls(raw));
      }
    }
    if (/^name:\s*"/.test(tr)) dq++;
    if (/^name:\s*'/.test(tr)) sq++;
  }
  return {
    nestedOffset: nestedOffset > 0 ? nestedOffset : 0,
    quote: dq >= sq ? '"' : "'",
  };
}

export function serPatchM(models, itemIndent, style = { nestedOffset: 0, quote: "'" }) {
  const ind = " ".repeat(itemIndent);
  const cont = " ".repeat(itemIndent + 2);
  const nested = " ".repeat(itemIndent + 2 + (style.nestedOffset || 0));
  const quote = style.quote || "'";
  const out = [];
  for (const m of models) {
    out.push(`${ind}- id: ${yamlScalar(m.id, quote)}`);
    if (m.name != null) out.push(`${cont}name: ${yamlScalar(m.name, quote)}`);
    if (m.contextWindow) out.push(`${cont}contextWindow: ${m.contextWindow}`);
    if (m.maxTokens) out.push(`${cont}maxTokens: ${m.maxTokens}`);
    if (Array.isArray(m.input) && m.input.length) {
      out.push(`${cont}input:`);
      for (const v of m.input) out.push(`${nested}- ${yamlScalar(v, quote)}`);
    }
  }
  return out;
}

/**
 * 替换 patch 中 llm-pi-ai → nvidia → models 列表。
 */
export function replacePatchNvidia(text, models) {
  const L = text.split("\n");
  const blk = entryBlocks(text).find((b) => b.id === "llm-pi-ai");
  if (!blk) return null;
  const cfg = findKeyLine(L, blk.start + 1, blk.end, "config", blk.dash);
  if (!cfg) return null;
  const prov = findKeyLine(L, cfg.line + 1, blk.end, "providers", cfg.indent);
  if (!prov) return null;
  const heads = [];
  for (let i = prov.line + 1; i < blk.end; i++) {
    const tr = L[i].trim();
    if (!tr || tr.startsWith("#")) continue;
    const ind = ls(L[i]);
    if (ind <= prov.indent) break;
    const m = tr.match(/^([\w.-]+):\s*$/);
    if (m) heads.push({ name: m[1], indent: ind, line: i });
  }
  if (!heads.length) return null;
  const op = Math.min(...heads.map((h) => h.indent));
  const nv = heads.find((h) => h.name === "nvidia" && h.indent === op);
  if (!nv) return null;
  let nvEnd = blk.end;
  for (let i = nv.line + 1; i < blk.end; i++) {
    const tr = L[i].trim();
    if (!tr || tr.startsWith("#")) continue;
    if (ls(L[i]) <= nv.indent) { nvEnd = i; break; }
  }
  const mk = findKeyLine(L, nv.line + 1, nvEnd, "models", nv.indent);
  if (!mk) return null;
  const list = readListBlock(L, mk.line + 1, nvEnd, mk.indent);
  const itemIndent = list.itemIndent ?? (mk.indent + 2);
  const style = detectBlockStyle(L.slice(list.start, Math.max(list.start, list.end)));
  const keptComments = [];
  if (list.end > list.start) {
    for (let i = list.start; i < list.end; i++) {
      if (L[i].trim().startsWith("#")) keptComments.push(L[i]);
    }
  }
  const out = [
    ...L.slice(0, mk.line + 1),
    ...keptComments,
    ...serPatchM(models, itemIndent, style),
    ...L.slice(list.end > list.start ? list.end : mk.line + 1),
  ];
  return out.join("\n");
}

// ── 旧版 settings.yaml 兼容解析与写回 ──────────────────────────────

export function extractSettingsNvidia(txt) {
  const L = txt.split(/\r?\n/);
  const out = [];
  let ins = false, im = false, sb = -1;
  for (const raw of L) {
    const tr = raw.trim(), i = ls(raw);
    if (/^ {4}nvidia(\s*:|$)/.test(raw)) { ins = true; sb = i; continue; }
    if (ins && tr.length > 0 && i <= sb && !tr.startsWith("#")) { ins = false; im = false; }
    if (!ins) continue;
    if (/^ {6}models:\s*$/.test(raw)) { im = true; continue; }
    if (!im) continue;
    if (/^ {8}- /.test(raw)) {
      const c = tr.slice(2).trim();
      const m = c.match(/^(id|name)\s*:\s*(.+)$/);
      if (m) out.push({ [m[1]]: sc(m[2]) });
      else out.push({ id: c });
    }
  }
  return out;
}

export function replaceSettingsYaml(txt, models) {
  const lines = txt.length ? txt.split(/\r?\n/) : [];
  const ser = models
    .map(
      (m) =>
        `        - id: ${JSON.stringify(m.id)}\n` +
        `          name: ${JSON.stringify(m.name || m.id)}\n` +
        (m.contextWindow ? `          contextWindow: ${m.contextWindow}\n` : "") +
        (m.maxTokens ? `          maxTokens: ${m.maxTokens}\n` : "") +
        (Array.isArray(m.input) && m.input.length
          ? `          input:\n${m.input.map((v) => `            - ${JSON.stringify(v)}`).join("\n")}\n`
          : ""),
    )
    .join("");

  let nvidiaIdx = -1, modelsIdx = -1, modelsEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "nvidia:" && lines[i].startsWith("    ")) nvidiaIdx = i;
    if (nvidiaIdx !== -1 && /^ {6}models:\s*$/.test(lines[i])) {
      modelsIdx = i;
      let j = i + 1;
      while (j < lines.length && /^ {8}/.test(lines[j])) j++;
      modelsEnd = j;
      break;
    }
  }

  if (nvidiaIdx === -1) {
    const append = `\n    nvidia:\n      apiKeyEnv: NVIDIA_API_KEY\n      baseURL: https://integrate.api.nvidia.com/v1\n      api: openai-completions\n      models:\n${ser}`;
    return txt + append;
  }
  if (modelsIdx === -1) {
    const insertAt = nvidiaIdx + 1;
    return [
      ...lines.slice(0, insertAt),
      "      models:",
      ...ser.split("\n").filter((l) => l !== ""),
      ...lines.slice(insertAt),
    ].join("\n");
  }
  return [
    ...lines.slice(0, modelsIdx),
    "      models:",
    ...ser.split("\n").filter((l) => l !== ""),
    ...lines.slice(modelsEnd),
  ].join("\n");
}

// ── 源发现与写回调度 ───────────────────────────────────────────────

export function resolveSources(settingsPath) {
  const out = [];
  if (settingsPath && existsSync(settingsPath)) {
    out.push({ kind: "settings", path: settingsPath });
  }
  let dirs = [];
  try {
    dirs = readdirSync(PROFILES_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {}
  const candidates = [...dirs.map((d) => join(PROFILES_ROOT, d, "cordis.patch.yml"))];
  candidates.push(join(PROFILES_ROOT, "cordis.patch.yml"));
  for (const p of candidates) {
    if (existsSync(p)) out.push({ kind: "patch", path: p });
  }
  return out;
}

export function readSource(source, read) {
  let txt;
  try { txt = read(source.path); } catch { return null; }
  if (source.kind === "settings") {
    const models = extractSettingsNvidia(txt);
    return {
      nvidia: models,
      hasNvidia: /^\s*nvidia:/m.test(txt),
      hasPiAi: /^llm-pi-ai:/m.test(txt),
    };
  }
  const pia = patchPiAi(txt);
  if (!pia) return null;
  const nv = pia.providers.find((p) => p.name === "nvidia");
  return {
    nvidia: nv ? nv.models : [],
    hasNvidia: !!nv,
    hasPiAi: true,
  };
}

export function readAll(sources, read) {
  const views = [];
  for (const s of sources) {
    const v = readSource(s, read);
    if (v) views.push({ source: s, view: v });
  }
  // 主读源：优先有 nvidia 模型的 patch 源，否则取 settings 源
  let primary = null;
  for (const v of views) {
    if (v.source.kind === "patch" && v.view.hasNvidia && v.view.nvidia.length > 0) {
      primary = v;
      break;
    }
  }
  if (!primary) {
    primary = views.find((v) => v.view.hasNvidia) || views[0] || null;
  }
  return {
    models: primary ? primary.view.nvidia : [],
    primary: primary ? primary.source : null,
    views,
  };
}

export function planWrites(sources, models, read) {
  const writes = [];
  const warnings = [];
  for (const s of sources) {
    let txt;
    try { txt = read(s.path); } catch {
      warnings.push(`${s.path}: 读取失败，跳过`);
      continue;
    }
    let next = null;
    try {
      next = s.kind === "settings" ? replaceSettingsYaml(txt, models) : replacePatchNvidia(txt, models);
    } catch (e) {
      warnings.push(`${s.path}: 解析失败（${String(e)}），跳过`);
      continue;
    }
    if (next == null) {
      warnings.push(`${s.path}: 未找到 llm-pi-ai → nvidia 锚点，跳过`);
      continue;
    }
    writes.push({ path: s.path, kind: s.kind, text: next });
  }
  return { writes, warnings };
}
