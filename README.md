# agy-lite-quota

> **Zero-daemon, zero-injection quota guard hook, chat-triggered usage exporter skill, and lightweight terminal watcher for Google Antigravity.**  
> 专为 Google Antigravity（Win / macOS / Linux / WSL2）打造的**零常驻、零注入、零依赖**防滚雪球软护栏与纯对话一键用量导出套件。

---

## 为什么做这个工具？（Why）

市面上的 Antigravity 监控插件大多采用常驻 Electron 注入、高频 RPC 轮询或全量扫描数千份历史轨迹，容易拖慢客户端甚至触碰条款红线；而简单的自写上下文提醒脚本又常漏算 `cache_read_tokens`，把 200k+ 的真实上下文误判成几千 token，导致 Claude/GPT 第三方周池在超长会话里悄悄烧穿。

**`agy-lite-quota`** 坚持极简与官方合规边界：

- **0 常驻进程 / 0 Electron 注入 / 0 凭据读取**：完全基于官方 `hooks.json`、`SKILL.md`、`agy usage --json` 与本地只读 `transcript.jsonl`，不改客户端、不碰 OAuth、不做多号切号。
- **修复缓存失明 + 分模型池双轴预警**（`hooks/context-guard.mjs`）：
  - 倒序读取当前会话末尾 `≤256 KB`，准确累加 `input_tokens + cache_read_tokens + cache_creation_tokens`；
  - 区分 **Claude/GPT 第三方池（默认 `60k / 30 步` 预警、`100k / 60 步` 收口）** 与 **Gemini 池（默认 `120k / 80 步` 预警、`200k / 140 步` 收口）**；
  - 自动识别 `/compact` 体积回落并重置步数基线；中途从 Gemini 切入 Claude 时立即重评；
  - 仅通过 `metadata.user_markdown` 向用户展示软提醒，`systemMessage` 置空，**不污染模型上下文、不破坏 Prompt Cache**。
- **纯对话按需导出双端报告**（`skills/quota-report/`）：
  - 平时 0 内存占用；需要时新开对话说一句 `导出最近 7 天用量` 或 `/quota-report`，秒级合并扫描 **Windows + WSL2**（桌面交互 + CLI）四分桶用量并附带官方 `agy usage --json` 余额，生成 Markdown 报告 + Excel 兼容 UTF-8 BOM CSV + Top 滚雪球会话榜。
- **可选独立终端实时监控**（`tools/watch-quota.mjs`）：
  - 仅在重度干活时按需打开外部终端，空闲时 0 字节读取、单次读轨迹 `<2ms`，关窗即释放 100% 内存。

---

## 目录结构（Structure）

```text
agy-lite-quota/
├── hooks/
│   ├── context-guard.mjs          # PreInvocation 分模型 + 实步数软护栏
│   └── hooks.example.json         # hooks.json 挂载示例
├── skills/
│   └── quota-report/
│       ├── SKILL.md               # 纯对话触发的按需导出 Skill
│       └── scripts/
│           └── export-usage.mjs   # 零依赖历史用量与官方额度合并导出脚本
├── tools/
│   └── watch-quota.mjs            # 可选独立终端实时盯盘脚本
├── tests/
│   ├── context-guard.test.mjs     # 护栏 6 项回归测试
│   └── export-usage.test.mjs      # 导出器合成数据端到端测试
├── package.json                   # 纯 Node.js >= 18，零第三方依赖
└── LICENSE                        # MIT
```

---

## 3 步快速安装（Quick Start）

前置要求：**Node.js >= 18**（零 `npm install` 依赖）。

### 1. 安装防滚雪球软护栏（推荐，日常自动值守）

将 `hooks/context-guard.mjs` 复制到你的 Antigravity 配置脚本目录：

- **Windows**：`%USERPROFILE%\.gemini\config\scripts\context-guard.mjs`
- **macOS / Linux / WSL2**：`~/.gemini/config/scripts/context-guard.mjs`

然后将 `hooks/hooks.example.json` 中的 `"context-window-soft-guard"` 条目合并进你的 `~/.gemini/config/hooks.json`（已有其他 hook 如 `thrash-guard` 等请保留，不要整文件覆盖）。

> 所有阈值均可通过环境变量覆写：`AGY_CONTEXT_WARN_TOKENS`、`AGY_CONTEXT_HIGH_TOKENS`、`AGY_CONTEXT_WARN_STEPS`、`AGY_CONTEXT_3P_WARN_TOKENS`、`AGY_CONTEXT_3P_HIGH_TOKENS`、`AGY_CONTEXT_3P_WARN_STEPS` 等。

### 2. 安装纯对话一键导出 Skill（无需敲命令）

将 `skills/quota-report/` 整个目录复制到：

- **Windows**：`%USERPROFILE%\.gemini\config\skills\quota-report\`
- **macOS / Linux / WSL2**：`~/.gemini/config/skills/quota-report/`

*(若使用 Windows + WSL2 双端开发，建议两端各放一份，即可在任意一端自动合并导出四分桶报告。)*

安装后，随时新开对话输入 **`/quota-report`** 或 **“导出最近 7 天用量”** 即可自动生成 Markdown 与 CSV 报告（默认输出到系统临时目录 `agy-quota-reports`，可通过 `AGY_QUOTA_REPORT_DIR` 或 `--out <dir>` 自定义）。

### 3. （可选）按需启动独立终端实时监控

```bash
node tools/watch-quota.mjs                # 实时刷新（按 r 手动刷新，按 q 退出）
node tools/watch-quota.mjs --once         # 单次快照后立即退出
node tools/watch-quota.mjs --no-quota     # 仅盯当前会话上下文与步数，不调用 agy usage
```

---

## 运行测试（Testing）

```bash
npm test
# 或直接运行：
node --test tests/*.test.mjs
```

---

## 合规声明（Compliance）

本项目为纯本地只读工具，仅依赖 Google Antigravity 官方公开的 `hooks.json` 生命周期契约、`SKILL.md` 规范、`agy usage --json` 命令以及本地 `transcript.jsonl` 日志；不修改官方客户端文件、不提取或代理 OAuth 凭据、不提供多账号切号或额度共享功能。

## License

MIT
