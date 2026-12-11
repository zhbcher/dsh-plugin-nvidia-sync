# dsh-plugin-nvidia-sync

NVIDIA 免费模型自动同步插件（DeepSeek Harness / DSH）。

每周一北京时间定时拉取 [NVIDIA NIM](https://build.nvidia.com) 上所有可用模型，前置过滤非对话类（embedding / clip / reward / detector / parse），对候选模型**并发真实调用测速验证**，达标的模型连同实测规格（上下文窗口、maxTokens、输入模态）一并写回 DSH 的模型配置；连续失效的模型经**三击制状态机**剔除，404/410 已下线模型立即移除——让 DSH 网页的模型列表始终是一份"当前真的能用"的 NVIDIA 免费模型清单。

```text
┌────────────┐  spawn   ┌───────────────────┐  write   ┌───────────────────────────────┐
│ DSH 宿主    │─────────▶│ engine.mjs 引擎     │────────▶│ 配置源（多源同写）             │
│ (index.js) │          │ 拉取+过滤+并发测速   │         │ · ~/.dsh/profiles/*/cordis.   │
└──────▲─────┘          │ +三击制状态机        │         │   patch.yml（新版，实际生效）   │
       │                └───────────────────┘         │ · ~/.dsh/settings.yaml（旧版）  │
       │ GET/POST /api/nvidia-sync/*                  └───────────────────────────────┘
┌──────┴─────┐
│ 设置页面板   │  Sync Now 按钮 + 同步进度 + 模型健康列表 + 参数配置
│ (client.js)│
└────────────┘
```

## 功能特性

- **每周一定时同步**：北京时间周一凌晨（默认 02:00，`syncHourBJ` 可配）自动执行；自研 `setTimeout` 定时，不依赖 DSH scheduler，重启后自动重排
- **独立引擎子进程架构**：同步逻辑跑在 `spawn node engine.mjs` 子进程里，大量 fetch 测速不占用 DSH 主进程；手动同步异步触发，DSH 重启也不中断，进度实时写盘供面板轮询
- **前置过滤非对话模型**：按 id 正则排除 embed / clip / reward / detector / parse 类，测速前就砍掉无效请求
- **并发测速验证**：默认 6 路并发，轮数、超时、重试退避均可配；以 `completion_tokens / 耗时` 计算 tok/s，只有达到 `minTokensPerSec`（默认 1）才算达标
- **三击制状态机**：验证失败累计 `failCount`，连续 `maxFailCount`（默认 3）次失效从配置移除；此后任一次验证通过立即复活并清零。**404/410 直接判定下线，绝不重试浪费时间**
- **四级规格解析**（上下文 / maxTokens / 输入模态）：
  1. 抓取 build.nvidia.com 模型页解析实际 `contextLength` / `inputModalities`
  2. 原厂权威字典（KNOWN_CONTEXT / KNOWN_MAX_TOKENS / KNOWN_MODAL，覆盖 nemotron、step-5-preview、deepseek-v4.1-flash、glm-5.3 等）
  3. OpenRouter 全网民模型元数据表兜底
  4. 默认值兜底；`maxTokens` 统一钳制 ≤131072 且随上下文收缩，防止输出预留过多挤爆输入
- **新旧配置源通吃**：DSH 新版（桌面 App / 新 web）把模型配置从 `~/.dsh/settings.yaml` 迁到了 `~/.dsh/profiles/*/cordis.patch.yml`。读取取并集供面板展示，写回时**外科手术式精准替换 nvidia 节点的 models 列表**——保留原 YAML 缩进与注释，写前自动 `.bak` 备份，所有含 `llm-pi-ai → nvidia` 锚点的源一起更新
- **中文设置面板**：立即同步（带进度条与当前模型反馈）、上次/下次同步时间、模型健康列表（实测 tok/s、延迟、能力标签：深度推理 / 多模态识图 / 代码专家 / 安全风控等）、阈值与测速参数在线配置、API Key 健康检查
- **鉴权**：本机 / 局域网 / Tailscale CGNAT 直连放行，或持有效登录会话（DSH BrowserAuth Cookie、Webroad PIN、遗留 public-web 会话）

## 安装

### 方式一：GitHub 安装（推荐）

```bash
dsh plugin --profile web add github:zhbcher/dsh-plugin-nvidia-sync
```

### 方式二：本地路径安装

```bash
dsh plugin --profile web add /path/to/dsh-plugin-nvidia-sync
```

安装时 bundle patch（`cordis.patch.yml`）会自动把插件条目插入 profile 的插件名册，**不要**再在 profile patch 里手工插同一行（重复 id 会崩 loader）。

## 前置条件

DSH 已配置 NVIDIA NIM 的 API Key，插件按以下顺序查找：

1. 环境变量 `NVIDIA_API_KEY`
2. `~/.dsh/.credentials.yaml` 中的 `NVIDIA_API_KEY:` 行

## 配置项

配置持久化在 `~/.dsh/nvidia-sync.json`（可在面板上改，也可直接编辑）：

| 键 | 默认 | 说明 |
|---|---|---|
| `syncHourBJ` | `2` | 每周一同步时刻（北京时间，0-23） |
| `dailySync` | `true` | 开关每周一定时同步 |
| `minTokensPerSec` | `1` | 测速达标阈值（tok/s） |
| `testRounds` | `1` | 每个模型测速轮数 |
| `maxConcurrency` | `6` | 并发测速路数 |
| `testTimeoutMs` | `12000` | 单次测速超时（ms） |
| `testRetries` | `1` | 失败重试次数（400ms×n 退避；404/410 不重试） |
| `maxFailCount` | `3` | 三击制：连续失效多少次移出配置 |
| `prompt` | `"ping"` | 测速用的提示词 |
| `maxTokens` | `16` | 测速请求的 max_tokens |

### 环境变量

| 变量 | 作用 |
|---|---|
| `DSH_HOME` | DSH 主目录（默认 `~/.dsh`） |
| `NVIDIA_API_KEY` | NVIDIA API Key（优先级最高） |
| `NVIDIA_SYNC_SETTINGS` | 覆盖 settings.yaml 路径 |
| `NVIDIA_SYNC_CONFIG` | 覆盖运行配置路径 |
| `NVIDIA_SYNC_PROFILES` | 覆盖 profiles 根目录 |

## HTTP API

所有接口都要求本机/局域网直连或有效登录会话，否则 403。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/nvidia-sync/status` | 当前配置 + 生效模型列表 + 同步进度 |
| POST | `/api/nvidia-sync/sync` | 触发一次同步（异步，立即返回） |
| GET/POST | `/api/nvidia-sync/config` | 读 / 写配置 |
| GET | `/api/nvidia-sync/health` | 检查 NVIDIA API Key 可用性 |

## 开发

```bash
node --test 'tests/*.test.mjs'   # 单元测试
```

文件结构：

```text
dsh-plugin-nvidia-sync/
├── cordis.patch.yml   # bundle patch：安装时插入 profile 插件名册
├── lib/
│   ├── index.js       # 宿主：REST 路由 + 每周一定时 + 引擎子进程管理
│   ├── engine.mjs     # 同步引擎 CLI：sync / status / health / config
│   ├── sources.mjs    # 配置源解析与写回（新旧双源，零依赖 YAML 手术）
│   └── client.js      # 浏览器端设置面板（React，DSH client registry 加载）
└── tests/             # node:test 单元测试
```

## License

MIT