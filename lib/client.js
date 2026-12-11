/**
 * dsh-plugin-nvidia-sync — 浏览器端模块（Client half）
 *
 * 由 DSH 的 client registry 加载，提供「NVIDIA 免费模型同步」设置面板。
 * 支持：
 *   1. 实时读取 profile patch 中生效的 NVIDIA 模型列表
 *   2. 极速并发探活与同步（带进度条与当前模型反馈）
 *   3. 自动剔除 410/404 下线模型，确保写入的模型真实可用
 *   4. 参数配置与定时同步管理
 */

window.__ModuleLoader__.load({ id: "dsh-plugin-nvidia-sync", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;

const React = require("react");
const inject = ["slots"];

const C = {
  ok: "#4ade80",
  warn: "#fbbf24",
  bad: "#f87171",
  dim: "#888",
  panelBg: "#1a1a1a",
  cardBg: "#141414",
  border: "#2a2a2a",
  primary: "#2563eb",
  primaryHover: "#1d4ed8",
};

const cardStyle = {
  border: "1px solid " + C.border,
  borderRadius: 8,
  padding: "12px 14px",
  marginBottom: 12,
  background: C.panelBg,
};

const subCardStyle = {
  border: "1px solid " + C.border,
  borderRadius: 6,
  padding: "10px 12px",
  marginBottom: 10,
  background: C.cardBg,
};

const titleStyle = { fontWeight: 600, fontSize: 13, margin: "0 0 8px", color: "#e5e5e5" };
const helpStyle = { fontSize: 12, color: C.dim, margin: "0 0 10px", lineHeight: 1.6 };
const labelStyle = { fontSize: 12, color: "#c0c0c0", margin: "0 0 4px" };

function btnStyle(disabled, isPrimary = true) {
  return {
    padding: "6px 16px",
    borderRadius: 6,
    cursor: disabled ? "not-allowed" : "pointer",
    background: disabled ? "#444" : (isPrimary ? C.primary : "#333"),
    color: "#fff",
    border: "none",
    fontSize: 12,
    fontWeight: 500,
    transition: "background 0.2s",
  };
}

const inputStyle = {
  flex: "1",
  padding: "6px 8px",
  borderRadius: 6,
  background: "#0f0f0f",
  color: "#e5e5e5",
  border: "1px solid #333",
  fontSize: 12,
  width: "100%",
  boxSizing: "border-box",
};

const msgOk = { color: C.ok, fontSize: 12, marginTop: 8 };
const msgBad = { color: C.bad, fontSize: 12, marginTop: 8 };

async function apiGet(path) {
  const r = await fetch(path, { headers: { accept: "application/json" } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error || "HTTP " + r.status);
  return data;
}

async function apiPost(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error || "HTTP " + r.status);
  return data;
}

function Panel() {
  const [status, setStatus] = React.useState({ loading: true });
  const [config, setConfig] = React.useState({});
  const [msg, setMsg] = React.useState(null);
  const [syncing, setSyncing] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [showModels, setShowModels] = React.useState(true);

  // 表单状态
  const [syncHourBJ, setSyncHourBJ] = React.useState(2);
  const [dailySync, setDailySync] = React.useState(true);
  const [minTokensPerSec, setMinTokensPerSec] = React.useState(1);
  const [maxConcurrency, setMaxConcurrency] = React.useState(6);
  const [testTimeoutMs, setTestTimeoutMs] = React.useState(12000);

  async function load() {
    try {
      const [s, c] = await Promise.all([
        apiGet("/api/nvidia-sync/status"),
        apiGet("/api/nvidia-sync/config"),
      ]);
      setStatus(s);
      setConfig(c?.config || {});
      const sp = s.syncInProgress;
      if (sp && !sp.finishedAt && Date.now() - (sp.startedAt || 0) < 180000) {
        setSyncing(true);
      }
    } catch (e) {
      setMsg({ kind: "bad", text: "加载失败：" + String(e) });
    }
  }

  React.useEffect(function () {
    load();
  }, []);

  React.useEffect(function () {
    if (!config || Object.keys(config).length === 0) return;
    if (config.syncHourBJ !== undefined) setSyncHourBJ(config.syncHourBJ);
    if (config.dailySync !== undefined) setDailySync(config.dailySync);
    if (config.minTokensPerSec !== undefined) setMinTokensPerSec(config.minTokensPerSec);
    if (config.maxConcurrency !== undefined) setMaxConcurrency(config.maxConcurrency);
    if (config.testTimeoutMs !== undefined) setTestTimeoutMs(config.testTimeoutMs);
  }, [config]);

  // 轮询同步状态
  React.useEffect(() => {
    if (!syncing) return;
    let timer = null;
    let active = true;

    async function poll() {
      try {
        const s = await apiGet("/api/nvidia-sync/status");
        if (!active) return;
        setStatus(s);
        const sp = s.syncInProgress;
        if (sp && sp.finishedAt) {
          setSyncing(false);
          const r = sp.result;
          if (r && r.ok) {
            setMsg({
              kind: "ok",
              text: "同步完成 ✓ 成功更新 " + (r.qualified || []).length + " 个可用模型，下线 " + (r.offline || []).length + " 个失效模型！配置已写入 profile patch。",
            });
          } else {
            setMsg({ kind: "bad", text: "同步异常：" + (r?.error || "未知原因") });
          }
          return;
        }
        timer = setTimeout(poll, 1500);
      } catch (e) {
        if (active) timer = setTimeout(poll, 2500);
      }
    }

    poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [syncing]);

  async function onSync() {
    setSyncing(true);
    setMsg({ kind: "ok", text: "正在触发极速探活同步（约需 20-30 秒）…" });
    try {
      const r = await apiPost("/api/nvidia-sync/sync", {});
      if (!r.ok) {
        setMsg({ kind: "bad", text: r.error || "同步触发失败" });
        setSyncing(false);
      }
    } catch (e) {
      setMsg({ kind: "bad", text: "同步触发失败：" + String(e) });
      setSyncing(false);
    }
  }

  async function onSave() {
    setSaving(true);
    setMsg(null);
    try {
      const body = {
        syncHourBJ: Number(syncHourBJ) || 2,
        dailySync: !!dailySync,
        minTokensPerSec: Number(minTokensPerSec) || 1,
        maxConcurrency: Number(maxConcurrency) || 6,
        testTimeoutMs: Number(testTimeoutMs) || 12000,
      };
      const r = await apiPost("/api/nvidia-sync/config", body);
      setConfig(r.config);
      setMsg({ kind: "ok", text: "配置已保存 ✓" });
    } catch (e) {
      setMsg({ kind: "bad", text: "保存失败：" + String(e) });
    } finally {
      setSaving(false);
    }
  }

  const row = function (label, control, hint) {
    return React.createElement("div", { style: { marginBottom: 10 } },
      React.createElement("p", { style: labelStyle }, label),
      control,
      hint ? React.createElement("p", { style: { ...labelStyle, color: C.dim, marginTop: 3 } }, hint) : null,
    );
  };

  const num = function (v, set, min, max) {
    return React.createElement("input", {
      type: "number",
      min: min,
      max: max,
      value: v,
      onChange: function (e) { set(parseInt(e.target.value) || min); },
      style: inputStyle,
    });
  };

  const currentModels = status.modelsDetail || [];
  const progress = status.syncInProgress?.progress || null;

  return React.createElement("div", { style: cardStyle },
    React.createElement("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
      React.createElement("p", { style: { ...titleStyle, fontSize: 14 } }, "NVIDIA 免费模型同步"),
      React.createElement("button", {
        onClick: onSync,
        disabled: syncing,
        style: btnStyle(syncing, true),
      }, syncing ? "同步中…" : "立即同步")
    ),
    React.createElement("p", { style: helpStyle },
      "定期拉取 NVIDIA 免费可用模型，排除非对话类模型并做轻量探活测速，" +
      "过滤下线模型（如 410 Gone）后自动写入生效配置源（cordis.patch.yml）。"
    ),

    // 进度反馈
    syncing && progress && React.createElement("div", { style: { ...subCardStyle, borderColor: C.primary } },
      React.createElement("div", { style: { display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 6 } },
        React.createElement("span", { style: { color: "#e5e5e5" } },
          "正在探活: " + progress.done + " / " + progress.total + (progress.currentModel ? " (" + progress.currentModel + ")" : "")
        ),
        React.createElement("span", { style: { color: C.ok } }, Math.round(progress.current * 100) + "%")
      ),
      React.createElement("div", { style: { width: "100%", height: 6, background: "#222", borderRadius: 3, overflow: "hidden" } },
        React.createElement("div", {
          style: {
            width: (progress.current * 100) + "%",
            height: "100%",
            background: C.primary,
            transition: "width 0.3s ease",
          }
        })
      )
    ),

    msg && React.createElement("p", { style: msg.kind === "ok" ? msgOk : msgBad }, msg.text),

    // 状态概览卡片
    React.createElement("div", { style: subCardStyle },
      React.createElement("p", { style: { ...titleStyle, margin: "0 0 6px" } }, "运行状态"),
      React.createElement("div", { style: { fontSize: 12, color: C.dim, lineHeight: 1.8 } },
        React.createElement("div", null, "生效配置源：", React.createElement("span", { style: { color: "#e5e5e5" } }, status.primarySource || "profiles/*/cordis.patch.yml")),
        React.createElement("div", null, "当前生效模型：", React.createElement("span", { style: { color: C.ok, fontWeight: 600 } }, Array.isArray(status.nvidiaModels) ? status.nvidiaModels.length : 0), " 个可用对话模型"),
        React.createElement("div", null, "上次同步时间：", status.lastRun ? new Date(status.lastRun).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "从未"),
      )
    ),

    // 当前在用模型明细卡片
    currentModels.length > 0 && React.createElement("div", { style: subCardStyle },
      React.createElement("div", {
        style: { display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer" },
        onClick: () => setShowModels(!showModels),
      },
        React.createElement("p", { style: { ...titleStyle, margin: 0 } }, "当前已配置模型清单 (" + currentModels.length + ")"),
        React.createElement("span", { style: { fontSize: 12, color: C.dim } }, showModels ? "收起 ▲" : "展开 ▼")
      ),
      showModels && React.createElement("div", { style: { marginTop: 8, maxHeight: 260, overflowY: "auto" } },
        React.createElement("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: 11 } },
          React.createElement("thead", null,
            React.createElement("tr", null,
              React.createElement("th", { style: { textAlign: "left", padding: "4px 6px", color: "#c0c0c0" } }, "模型 ID"),
              React.createElement("th", { style: { textAlign: "left", padding: "4px 6px", color: "#c0c0c0" } }, "能力定位"),
              React.createElement("th", { style: { textAlign: "right", padding: "4px 6px", color: "#c0c0c0" } }, "上下文"),
              React.createElement("th", { style: { textAlign: "right", padding: "4px 6px", color: "#c0c0c0" } }, "最大输出"),
              React.createElement("th", { style: { textAlign: "right", padding: "4px 6px", color: "#c0c0c0" } }, "模态"),
              React.createElement("th", { style: { textAlign: "right", padding: "4px 6px", color: "#c0c0c0" } }, "实测速度"),
            ),
          ),
          React.createElement("tbody", null,
            currentModels.map(function (m) {
              const isVision = Array.isArray(m.input) && m.input.includes("image");
              const speedText = m.tokensPerSec ? m.tokensPerSec + " tok/s" : "正常";
              return React.createElement("tr", { key: m.id, style: { borderTop: "1px solid #222" } },
                React.createElement("td", { style: { padding: "4px 6px", color: "#e5e5e5" } }, m.id),
                React.createElement("td", { style: { padding: "4px 6px", color: C.ok } }, m.capability || "通用对话"),
                React.createElement("td", { style: { textAlign: "right", padding: "4px 6px", color: C.dim } }, m.contextWindow ? Math.round(m.contextWindow / 1024) + "K" : "—"),
                React.createElement("td", { style: { textAlign: "right", padding: "4px 6px", color: C.dim } }, m.maxTokens ? Math.round(m.maxTokens / 1024) + "K" : "—"),
                React.createElement("td", { style: { textAlign: "right", padding: "4px 6px", color: isVision ? C.ok : C.dim } }, isVision ? "识图/文本" : "纯文本"),
                React.createElement("td", { style: { textAlign: "right", padding: "4px 6px", color: C.ok, fontWeight: 500 } }, speedText),
              );
            })
          )
        )
      )
    ),

    // 参数配置
    React.createElement("div", { style: { marginTop: 14 } },
      React.createElement("p", { style: titleStyle }, "参数配置"),
      row("并发测速数", num(maxConcurrency, setMaxConcurrency, 1, 10), "并发探活请求数（推荐 6）"),
      row("单次测速超时（ms）", num(testTimeoutMs, setTestTimeoutMs, 3000, 30000), "超过该时间判定不达标或无响应（默认 12000ms）"),
      row("最低速度阈值（tok/s）", num(minTokensPerSec, setMinTokensPerSec, 1, 1000), "低于该速度不入库（默认 1 tok/s）"),
      row("每日同步时间（北京时间，时）", num(syncHourBJ, setSyncHourBJ, 0, 23), "0-23 点，默认 2 点"),

      React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 8, margin: "10px 0" } },
        React.createElement("input", {
          type: "checkbox",
          checked: !!dailySync,
          onChange: function (e) { setDailySync(e.target.checked); },
          style: { width: 15, height: 15, accentColor: C.primary },
        }),
        React.createElement("span", { style: { fontSize: 12, color: "#e5e5e5" } }, "启用定时自动同步"),
      ),

      React.createElement("div", { style: { display: "flex", gap: 8, marginTop: 10 } },
        React.createElement("button", {
          onClick: onSave,
          disabled: saving,
          style: btnStyle(saving, false),
        }, saving ? "保存中…" : "保存配置"),
      )
    )
  );
}

function apply(ctx) {
  ctx.slots.inject("settings.section", function () {
    return ctx.slots.register({
      name: "settings.section",
      id: "nvidia-sync-panel",
      order: 55,
      label: function () { return "NVIDIA 免费模型同步"; },
    }, Panel);
  });
}

module.exports = { apply: apply, inject: inject };
return module.exports;
}});
