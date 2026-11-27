# Research Digital Employee（长时运行的研究数字员工 MVP）

一个基于 **TypeScript + DeepSeek V4.1 + SQLite(WAL) + 免费开源搜索/抓取链** 构建的长时运行数字员工最小可运行系统，重点验证：

- **自主研究执行**：不写死固定流程，数字员工自主规划、搜索、阅读一手资料、根据新发现调整研究方向并产出带依据的 Markdown 报告；
- **长时运行可靠性**：Step 级原子 Checkpoint、任务租约防重、`SIGINT`/崩溃后无缝 `resume` 续跑、工具幂等缓存、LLM 指数退避重试与外部源自动降级；
- **上下文与成本治理**：静态 System Prompt 保护上游 Prefix Cache、大网页全文落盘只回传摘要与引用路径、超阈值自动上下文压缩；
- **全链路可观测性**：Append-Only 事件日志与一键导出的 `trace_report.md`（含时间线、耗时、Token、Prefix Cache 命中率与失败诊断）；
- **底座与岗位解耦**：`src/infra/*` 公共底座零业务耦合，新增岗位只需在 `src/employees/*` 声明新的 `EmployeeSpec`。

### 设计说明（测试题 4 个设计问题完整回答）

测试题要求的 4 个设计问题回答均位于根目录 **[`./DESIGN.md`](./DESIGN.md)**：

1. **如何理解“数字员工”与普通 LLM 应用的区别？** → 见 [`DESIGN.md` §1](./DESIGN.md#1-如何理解数字员工与普通-llm-应用的区别)
2. **系统的核心模块如何划分，以及为什么？** → 见 [`DESIGN.md` §2](./DESIGN.md#2-系统的核心模块如何划分以及为什么)
3. **当前方案最重要的三个技术问题是什么？** → 见 [`DESIGN.md` §3](./DESIGN.md#3-当前方案最重要的三个技术问题是什么)
4. **如果系统已运行半年，积累了大量成功和失败记录，下一步最值得做的三项改进是什么？** → 见 [`DESIGN.md` §4](./DESIGN.md#4-如果系统已运行半年积累了大量成功和失败记录下一步最值得做的三项改进是什么)

### 实跑成品样例（无需 API Key 可直接审阅）

本仓库已归档一次真实调用 DeepSeek V4.1（`deepseek-flash`）完成的端到端 Coding Agent 架构调研产物（`examples/coding-agent-research/`）：
- 最终研究报告（25 KB，横向对比 8 个主流 Coding Agent，含 19 条可追溯一手来源引用）：[`examples/coding-agent-research/report.md`](./examples/coding-agent-research/report.md)
- 完整执行轨迹与可观测报告（34 步、90 次工具执行、**2 次自动上下文压缩**、**Step 26 预算熔断后 `pnpm resume` 无损续跑**、**81.6% Prefix Cache 命中率**）：[`examples/coding-agent-research/trace_report.md`](./examples/coding-agent-research/trace_report.md)
- 中间产物：研究计划 [`plan.md`](./examples/coding-agent-research/plan.md) 与对比笔记 [`notes/architecture_matrix.md`](./examples/coding-agent-research/notes/architecture_matrix.md)

---

## 快速开始

### 1. 环境要求
- Node.js **22+**（使用内置 `node:sqlite` 与 `fetch`，Windows/macOS/Linux 零 C++ 编译依赖）
- pnpm

### 2. 安装依赖与配置 API Key

```bash
pnpm install
cp .env.example .env
```

编辑 `.env`，填入你的 DeepSeek API Key：

```env
DEEPSEEK_API_KEY=sk-xxxxxxxx
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-flash
# 可选：若本地部署了开源 SearXNG，可配置以获得更稳定的元搜索（留空则自动用 DuckDuckGo + GitHub + Wikipedia 免费开源链）
# SEARXNG_URL=http://localhost:8080
```

### 3. 运行自动化验证测试（无需 API Key）

```bash
pnpm typecheck
pnpm test
```

测试完整验证了：**中途崩溃 → Checkpoint 恢复 → 工具缓存复用 → 交付物引用核验拦截 → LLM 503 指数退避 / 401 快速失败 → 上下文压缩安全边界**。

---

## 运行演示

### 场景 1：执行题目中的 Coding Agent 调研任务

```bash
pnpm start -- --goal "调研当前主流 Coding Agent 的技术架构，比较它们在任务规划、工具使用、上下文管理等方面的差异，并形成一份有依据的 Markdown 研究报告。"
```

运行结束后，产出位于 `data/workspaces/<task_id>/`：
- `report.md`：带 `[src_XXX]` 引用与参考链接的最终研究报告
- `sources/src_001.md ...`：原始抓取落盘的一手资料（含 URL 与抓取时间 frontmatter）
- `plan.md` / `notes/*.md`：数字员工自主维护的研究计划与中间笔记
- `trace_report.md`：全链路执行轨迹与指标报告

### 场景 2：验证长时运行“中途崩溃 + 断点续跑”

```bash
# 第 3 步完成后主动模拟进程崩溃
pnpm start -- --goal "调研当前主流 Coding Agent 的技术架构，比较它们在任务规划、工具使用、上下文管理等方面的差异，并形成一份有依据的 Markdown 研究报告。" --crash-after-step 3

# 从 SQLite 最新 Checkpoint 接着跑（已抓取的资料与缓存直接复用，不重复执行）
pnpm resume -- <上面输出的 task_id>
```

> 也可以在运行中途直接按 `Ctrl+C`，进程会优雅中断并保存状态为 `interrupted`，随时可执行 `pnpm resume -- <task_id>` 恢复。

### 场景 3：验证外部服务不稳定时的容错与降级

```bash
# 注入 1 次 LLM 503（验证指数退避重试）+ 1 次网页抓取超时（验证工具错误隔离与模型自适应换源）
pnpm start -- --goal "调研 Claude Code 与 OpenCode 的上下文管理差异并产出报告" --inject-fault llm_503_once,fetch_timeout_once
```

### 场景 4：开发者查看任务状态与排障 Trace

```bash
pnpm list
pnpm status -- <task_id>
pnpm trace -- <task_id> --export
```
