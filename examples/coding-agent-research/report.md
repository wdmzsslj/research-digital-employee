# 主流 Coding Agent 技术架构研究报告

> 研究范围：8 个当前主流/代表性 Coding Agent —— Claude Code、OpenAI Codex CLI、Gemini CLI、Cursor Agent、GitHub Copilot coding agent、Devin、OpenHands、SWE-agent。
> 证据口径：仅使用本次实际抓取并阅读的一手材料（官方文档、官方仓库 docs、论文原文），逐条以 `[src_XXX]` 标注；对闭源或未文档化的内部实现明确标注"未公开"而不做推测。
> 文档快照时间：2026-11（产品迭代快，具体行为以版本为准）。

---

## 一、执行摘要

1. **形态分化已基本定型为三类**：①"同步 harness"型（Claude Code、Codex CLI、Gemini CLI、Cursor Agent），在本地或 IDE 内以工具调用循环推进，人可随时介入 [src_018][src_014][src_024]；②"云端异步任务代理"型（GitHub Copilot coding agent、Devin），把对话式需求转成仓库内可 review 的变更 [src_023][src_025]；③"开源研究平台/系统"型（OpenHands、SWE-agent），以可插拔 agent 与可评测接口为核心资产 [src_001][src_004]。
2. **控制流高度收敛**：几乎所有系统都采用"模型推理 + 工具调用 + 结果回灌"的单线程 ReAct 式循环，产品差异不在循环本身，而在**循环之外的三层工程**：规划工件化、工具接口设计（ACI）、上下文预算治理。Claude Code 明确把架构描述为"模型（推理）+ 工具（行动）+ 管理上下文的 harness 层"[src_018]。
3. **任务规划存在"工件化"与"分权化"两条增强路径**：工件化 = 把计划写成磁盘上的持久对象（Claude Code 的 plan mode 计划在压缩后被重新注入）[src_020]；分权化 = 引入 coordinator/子代理把规划与执行拆到不同上下文（Cursor Projects 的 coordinator agent、Gemini CLI 与 Claude Code 的 subagents）[src_024][src_014][src_020]。
4. **工具接口出现两条明确路线**：通用 shell 路线（Codex、Gemini CLI、Claude Code 的 Execution 类工具）追求覆盖度 [src_009][src_014][src_018]；专用/受限接口路线（SWE-agent 的 Agent-Computer Interface）追求模型可操作性，论文显示接口设计本身就能显著改变成功率（SWE-bench pass@1 12.5%，HumanEvalFix 87.7%）[src_004][src_005]。
5. **上下文管理正从"截断/压缩"升级为"预算化分层"**：启动预加载（记忆文件、MCP 工具名、skill 描述）→ 运行时按需注入（path-scoped rules）→ 子代理隔离（大文件读取留在子上下文，只回传摘要）→ 压缩（带明确的"哪些内容重新注入"清单）[src_020][src_014]。Claude Code 文档甚至给出了各阶段 token 量级，说明上下文已被当作可计量预算来运营 [src_020]。
6. **安全边界成为一等架构问题**：Claude Code 以"本地 / 云端 VM / 远程控制"三环境区分执行面 [src_018]；Codex 用 sandbox + approvals 并将策略暴露为配置（`approval_policy`、`sandbox_workspace_write.network_access`）[src_031][src_009]；Gemini CLI 用 Policy Engine 做工具执行级细粒度控制 [src_014]；OpenHands 以沙箱化环境执行代码 [src_001]。

---

## 二、研究方法与范围

**来源分级**
- A 级（官方产品文档）：`code.claude.com/docs`（Claude Code）[src_018][src_020]、`developers.openai.com/codex`（Codex 配置）[src_009]、`raw.githubusercontent.com/openai/codex`（仓库 docs）[src_007][src_013][src_031]、`google-gemini/gemini-cli/docs`（Gemini CLI core/subagents）[src_014][src_016]、`cursor.com/docs`（Cursor Agent）[src_024]、`docs.github.com`（Copilot coding agent）[src_023]、`docs.devin.ai`（Devin repo setup 与文档索引）[src_025][src_028]。
- B 级（论文）：OpenHands（ICLR 2025）[src_001][src_003]、SWE-agent（ACI）[src_004][src_005]。

**比较维度**（对应第三、四章）：产品形态与执行位置 / 任务规划与控制流 / 工具接口与工具集 / 上下文管理 / 权限与沙箱 / 可扩展性。

**方法说明与局限**
- 所有论断限定在"已抓取文档所述"的层面；对 Cursor、Devin、Copilot 的**内部编排实现（如模型侧上下文工程、路由与压缩实现）未公开**，本文只记录其文档暴露的外部契约。
- 论文指标（SWE-bench 等）为特定基准快照，不能直接外推为产品能力。
- 抓取期间部分页面 404 或指向新域名（例如 Codex 的 sandbox 文档已迁移至 `developers.openai.com/codex/security`）[src_031]，此类情形按"官方指明的新位置"引用，不做内容推断。

---

## 三、横向对比矩阵

| 维度 | Claude Code | OpenAI Codex CLI | Gemini CLI | Cursor Agent | Copilot coding agent | Devin | OpenHands | SWE-agent |
|---|---|---|---|---|---|---|---|---|
| 形态 | 终端/IDE/桌面/云端同一 harness [src_018] | 本地 CLI，含非交互 `exec` 模式 [src_006][src_013] | 终端 CLI（cli/core 双包）[src_014] | IDE 侧边栏 Agent [src_024] | GitHub.com 与 Mobile 上的云端会话 [src_023] | Cloud + Desktop 双形态 [src_028] | 开源平台（MIT，ICLR'25）[src_001] | 研究系统 + ACI [src_004] |
| 规划机制 | 循环内自主规划；plan mode 计划落盘并在压缩后重注入 [src_018][src_020] | 循环内自主规划；`approval_policy` 决定何处需人批准 [src_009] | core 侧负责 prompt 构造与工具编排 [src_014] | instructions+tools+model 三件套；Projects 由 coordinator agent 规划并分派 [src_024] | 提问→计划变更→review 同一会话 [src_023] | 未公开 | 平台支持多种 agent 与多代理协作 [src_001] | 单循环 + 高度约束的动作空间 [src_005] |
| 工具接口 | 5 类内置工具：文件/搜索/执行/网络/代码智能 [src_018] | shell 为中心，配合 `shell_environment_policy` 控制环境暴露 [src_009] | 工具注册/解释/执行在 core；Policy Engine 管控 [src_014] | 搜索/读（含图片）/编辑/shell/浏览器/图像生成/规则检索/提问；工具调用次数不设上限 [src_024] | 文档未细化 | 文档未细化 | 代码 + 命令行 + 浏览器交互 [src_001] | 专用 ACI 命令 + 护栏 + 简洁反馈 [src_005] |
| 上下文管理 | 预加载 → 按需 rules → 子代理隔离 → 自动压缩（含保留清单）[src_020] | AGENTS.md 约定 [src_013]；压缩细节未公开 | GEMINI.md 分层发现 + @file 导入；历史压缩 [src_014] | 规则按需检索（Fetch Rules）[src_024]；压缩细节未公开 | 未公开 | 未公开 | 未公开 | 通过结构化短反馈抑制历史膨胀 [src_005] |
| 权限/沙箱 | local / cloud VM / remote control 三环境 [src_018] | sandbox + approvals；网络访问等以配置项声明 [src_031][src_009] | 工具本地执行依赖 sandboxing + Policy Engine [src_014] | checkpoints 便于回滚（本地、非 Git）[src_024] | 平台托管 | 仓库/环境 setup 前置 [src_025] | 沙箱化执行环境 [src_001] | 容器内执行 |
| 扩展机制 | skills、MCP、hooks、subagents [src_018] | `mcp_servers`、hooks（含 `allow_managed_hooks_only`）[src_009][src_007] | subagents、memory import、policy engine、local model routing [src_014] | rules、Projects [src_024] | 未公开 | 未公开 | 可插拔 agent、benchmark 集成 [src_001] | 配置化 ACI（研究用途）[src_005] |
| 可观测性/评测 | `/context` 实时分类统计 [src_020] | 配置分层与 profile 便于复现实验环境 [src_009] | `docs/behavioral-evals.md` 表明以行为评测约束 agent 行为 [src_012] | — | — | — | 内置多基准评测（SWE-Bench、WebArena 等）[src_001] | 论文级消融对比 [src_005] |

> 说明：破折号/“未公开”表示本次抓取材料未覆盖，或该能力属内部实现，不做推测。

---

## 四、分维度深入分析

### 4.1 任务规划与控制流

**（1）同一循环，不同"规划产物"**

Claude Code 把控制流显式定义为三阶段：**gather context → take action → verify results**，三个阶段相互交叠，步数由模型根据上一步结果决定，用户可在任意点打断并纠偏；文档同时明确"循环由模型（推理）与工具（行动）驱动，而 Claude Code 本身是提供工具、管理上下文的 harness 层"[src_018]。这一定位很关键：**规划能力放在模型里，产品工程负责给模型"看得见的世界"**。

其规划增强来自"工件化"：plan mode 中由 Claude 写下的计划会以文件形式保存，并在上下文压缩后被**重新注入**，即计划具有跨压缩生命周期的持久性 [src_020]。这是把"规划"从易被压缩掉的自然语言历史，升级为结构化状态。

**（2）审批点作为控制流的一部分**

Codex 把"循环在哪里停下来等人"抽象为策略配置：示例 profile 中 `approval_policy = "on-request"`，与模型、推理强度一起作为命名的配置层 [src_009]；仓库 docs 中存在 `exec.md`（非交互执行）与 `agents_md.md`（项目级指令）等文档 [src_013]。这种把"人在环"作为可配置控制流节点的做法，使同一 harness 能覆盖交互式结对与无人值守批处理两种模式。

**（3）规划"分权"：coordinator 与子代理**

- Cursor 的三组件模型为 instructions（系统提示 + rules）、tools、model，并强调针对每个前沿模型分别调优指令与工具；更大范围的工作交给 Projects，由 **coordinator agent 规划并把工作分派给其他 agent** [src_024]。
- Gemini CLI 的子代理被定义为"在主会话内运行的专用 agent，用于处理特定复杂任务（如深入探索代码库）"[src_016]，即把"深度探索"从主循环中剥离。
- Claude Code 的子代理同样以独立上下文完成研究，只回传摘要与少量元数据 [src_020]。

**结论**：任务规划的差异化不在"是否 ReAct"，而在 ①计划是否成为持久工件（抗压缩）；②规划权是否在 agent 之间分派（coordinator / subagent）；③审批点是否可声明式配置。

### 4.2 工具使用与 Agent-Computer Interface

**（1）工具集分层：通用能力 vs 专用原子操作**

Claude Code 将内置工具归为五类——文件操作、搜索、执行、网络、代码智能（后者依赖插件，编辑后可看到类型错误与告警）[src_018]。这种分类隐含一个设计判断：**工具不是越多越好，而是按"代理类型"覆盖**（读/找/跑/查/静态分析）。

Cursor 的工具面更"产品化"，除搜索、读文件（支持 png/jpg/gif/webp/svg 等图片进入视觉上下文）、编辑、shell 之外，还提供浏览器控制、图像生成、按类型与描述检索 rules、以及**在执行中提问**（等待用户回答时仍继续读文件/改代码/跑命令）[src_024]。同时文档明确"Agent 在执行任务期间工具调用次数没有上限"[src_024]——即用上下文预算而非步数上限来约束行为。

Gemini CLI 把工具生命周期放在 core：注册文件系统与 shell 等工具、解释模型的工具调用请求、以给定参数执行、把结果回灌模型 [src_014]；并用 Policy Engine 对工具执行做细粒度控制 [src_014]。

**（2）ACI：把"接口设计"当作一等公民**

SWE-agent 的核心论点是：LM agent 是一类新的终端用户，需要**为其专门设计的接口**。其 ACI 针对性增强了"创建与编辑代码文件、遍历整个仓库、执行测试与程序"三类能力，并在 SWE-bench 上取得 12.5% pass@1、HumanEvalFix 87.7%，且论文进一步分析了 ACI 设计如何影响 agent 行为与表现 [src_004][src_005]。工程含义是：**在同等模型下，动作空间与反馈格式的设计（简洁反馈、护栏式错误提示、编辑时校验）可以独立贡献性能**——这解释了为什么产品普遍从"裸 shell"走向"结构化编辑 + 结构化搜索"。

**（3）工具侧的"上下文净化"**

Codex 的 `shell_environment_policy.include_only=["PATH","HOME"]` 一类配置说明：工具执行不仅在权限上受限，还在**输入面**上受限（只暴露必要环境变量）[src_009]。这是常被忽视的一环——环境变量既是能力来源，也是提示注入与信息泄露面。

### 4.3 上下文管理：从压缩到"预算化分层"

这是当前各系统差异最大、也最能体现架构水平的维度。以 Claude Code 公开的分层模型为骨架，可以横向对照其余系统：

**层 1｜启动预加载（"常驻成本"）**
Claude Code 在用户输入前就把系统提示、auto memory（`MEMORY.md` 前 200 行或 25KB）、环境信息、MCP 工具名、skill 描述、用户级与项目级 `CLAUDE.md` 装入上下文；文档给出的示例量级为：系统提示 4,200 tokens、auto memory 680、环境 280、MCP 工具名 120、skill 描述 450、CLAUDE.md 320+1,800 [src_020][src_018]。**工具名与技能描述按"名字"预加载、按需取正文**，是控制常驻成本的关键技巧。
对应物：Gemini CLI 的 `GEMINI.md` 采用分层发现（当前目录→项目根→home，且搜索子目录），并支持 `@file.md` 模块化导入 [src_014]；Codex 使用 `AGENTS.md` 约定（仓库 docs 中 `agents_md.md`）[src_013]；Claude Code 也能在无 `CLAUDE.md` 时读取 `AGENTS.md` [src_018]——**跨工具的"记忆文件"正在收敛为事实标准**。

**层 2｜运行时按需注入**
Claude Code 的 path-scoped rules 在 Claude 读写/编辑触发文件时自动加载，PostToolUse hooks 在每次编辑后触发 [src_020]。Cursor 则以"Fetch Rules"工具按类型与描述检索规则 [src_024]，把规则检索变成显式工具调用而非隐式注入。两者是同一目标（只加载当下相关规范）的两种实现。

**层 3｜子代理隔离（"上下文防火墙"）**
大文件读取放到子代理的独立上下文，主上下文只收摘要：Claude Code 示例中子代理另用 9,890 tokens，而主上下文仅增加 420 tokens 的摘要 + 80 tokens 调用 [src_020]。Gemini CLI 与 Cursor Projects 也采用相同的"分派—汇总"结构 [src_016][src_024]。**这是当前最有效的长任务上下文手段**，代价是信息在摘要处有损、且需要额外的 agent 编排。

**层 4｜压缩与"保留契约"**
Claude Code 的压缩不是黑盒：文档明确列出压缩后哪些内容会**从磁盘重新注入**（项目根 `CLAUDE.md`、unscoped rules、auto memory、skill 描述重建、git 状态刷新、plan mode 计划、最近修改的最多 5 个文件重读、已调用 skill 正文按 5,000/25,000 tokens 封顶回注），哪些会被摘要（hook 注入内容等）[src_020]。示例中压缩前 22,225 tokens、压缩后 17,095 tokens [src_020]。Gemini CLI 亦实现了历史压缩，官方描述为"在信息传递上无损，但减少 token 数"[src_014]。
**架构启示**：压缩的可控性来自"重新注入清单"这一显式契约，而不是摘要质量本身。

**层 5｜会话持久化与可回溯**
Claude Code 把每条消息、工具调用与结果写入 `~/.claude/projects/` 下的明文 JSONL，从而支持 resume/fork，并在改动前对受影响文件做快照以便回滚 [src_018]；Cursor 用本地 checkpoints 做回滚（明确与 Git 分离，仅用于撤销 agent 改动）[src_024]。OpenHands 走得更远：把平台设计成事件流驱动的运行时，使"重放/复现/评测"成为框架能力 [src_001][src_003]。

### 4.4 执行环境、权限与沙箱

- **环境即产品矩阵**：Claude Code 明确三种执行环境——Local（本机，默认）、Cloud（Anthropic 托管 VM 或自托管环境）、Remote Control（本机执行、浏览器控制），并强调"无论界面如何，底层 agentic loop 相同" [src_018]。这条设计原则（harness 与执行面解耦）是支持多形态（CLI/桌面/IDE/CI）的前提。
- **策略声明式化**：Codex 把 sandbox 与 approvals 组合为可配置策略，示例涵盖 `approval_policy`、`sandbox_workspace_write.network_access`、shell 环境白名单，并支持 `~/.codex/config.toml` + profile 层叠加 [src_009][src_031]；企业侧还能用 `allow_managed_hooks_only` 之类设置收紧 hook 面 [src_007]。
- **工具执行级策略引擎**：Gemini CLI 的 Policy Engine 面向"工具执行"做细粒度控制，文档同时指出工具在本地执行时需依赖 sandboxing 机制以避免非预期修改 [src_014]。
- **容器化沙箱**：OpenHands 以沙箱化环境承载代码执行，并把多代理协作与基准评测纳入同一平台 [src_001]。
- **前置环境准备（async agent 的关键差异点）**：Devin 文档把"仓库 setup / 环境准备"作为上手阶段的一等环节 [src_025]，这与云端异步代理的形态一致——环境正确性必须在使用前被确定，而非运行时才暴露。

### 4.5 可扩展性与生态接口

- Claude Code 的扩展面分四类：skills（能力包）、MCP（外部服务）、hooks（生命周期自动化）、subagents（任务旁路），文档明确它们是"叠加在核心循环之上的一层" [src_018]。
- Gemini CLI 在 core 侧列出 subagents、`GEMINI.md` 导入、Policy Engine、实验性的本地模型路由 [src_014]，并在仓库 docs 中保留 `behavioral-evals.md` 等页面 [src_012]，显示"用行为评测约束 agent 行为"已被纳入工程流程。
- Codex 以 `mcp_servers.*` 配置启用外部工具服务（示例 `mcp_servers.context7.enabled=false`），并以 hooks 挂接生命周期事件 [src_009][src_007]。
- Cursor 以 rules + Projects 组织能力与协作 [src_024]；OpenHands 则以可插拔 agent 与 benchmark 集成作为平台扩展点 [src_001]。

**要点**：扩展机制的差异化不在"能不能接工具"，而在**接入点的位置**——是改提示（skills/rules）、改工具面（MCP）、改生命周期（hooks），还是改控制结构（subagents/coordinator）。

---

## 五、架构权衡与趋势判断

| 权衡 | 一种选择 | 另一种选择 | 证据与取舍 |
|---|---|---|---|
| 接口抽象层级 | 通用 shell（覆盖广、组合强） | 专用 ACI/结构化工具（模型易用、反馈紧凑） | SWE-agent 表明接口设计可独立带来显著收益 [src_004][src_005]；但通用 shell 是 Claude Code/Codex/Gemini CLI 的"执行"类工具基础 [src_018][src_009][src_014] |
| 规划位置 | 全部交给模型（最少约束、最灵活） | 计划落盘 / coordinator 分权（可控、可复用） | plan 重注入 [src_020]；Cursor Projects coordinator [src_024] |
| 上下文策略 | 压缩（成本低，信息有损） | 子代理隔离（无损保留原文在前台之外） | 子代理 9,890 tokens vs 主上下文 +420 [src_020] |
| 执行位置 | 本地（低延迟、全权限） | 云端/容器（可复现、可隔离） | 三环境矩阵 [src_018]；容器沙箱 [src_001]；Devin 前置环境 setup [src_025] |
| 安全控制点 | 操作系统/容器沙箱 | 应用层策略引擎 + 审批策略 | Codex sandbox+approvals [src_031][src_009]；Gemini Policy Engine [src_014] |
| 配置形态 | 单一配置文件 | 分层（base/profile/项目/CLI）+ 企业强约束 | Codex 的 profile 层叠与 managed hooks [src_009][src_007] |

**趋势**
1. **记忆文件收敛**：`CLAUDE.md` / `AGENTS.md` / `GEMINI.md` 功能等价，且 Claude Code 已支持回退读取 `AGENTS.md` [src_018][src_013][src_014]，跨工具的项目级"宪法"正在标准化。
2. **上下文工程从"技巧"变"指标"**：`/context` 分类统计、压缩前后 token 对照 [src_020]，意味着上下文进入可观测、可回归测试的工程范畴。
3. **控制流可编程化**：hooks（生命周期）、approvals（人机边界）、policy engine（工具执行）三者组合，使"流程"从硬编码走向配置 [src_018][src_009][src_014]。
4. **多代理从"并行"走向"分工"**：coordinator/子代理的主要价值不是提速，而是**上下文隔离与职责边界** [src_024][src_020][src_016]。
5. **评测驱动**：OpenHands 内置多基准评测 [src_001]、Gemini CLI 保留行为评测文档 [src_012]、SWE-agent 以消融证明接口设计收益 [src_005]，说明架构决策正越来越多地被基准与行为测试约束。

**风险提示（基于上述架构特征）**
- 上下文污染与提示注入：工具输出、hooks 输出、MCP 返回都会进入模型上下文；压缩会"摘要掉"规则类内容（path-scoped rules 与嵌套 `CLAUDE.md` 会被摘要，若需跨压缩持久必须提升到项目根）[src_020]。
- 权限漂移：审批策略与沙箱模式是可配置的，团队需要把配置分层（base/profile/managed）当作安全边界来治理 [src_009][src_007]。
- 评测外推风险：SWE-bench 等基准的高分不等于真实仓库任务成功率 [src_004][src_001]。

---

## 六、选型建议（基于架构特征）

| 场景 | 更契合的形态 | 理由（可溯源） |
|---|---|---|
| 大型仓库内的连续重构、需要随时纠偏 | 同步 harness（Claude Code / Codex CLI / Cursor） | 循环内可打断、可回滚/checkpoint、按需规则注入 [src_018][src_024][src_020] |
| 希望把"人审"变成流程配置、支持无人值守批处理 | Codex（`approval_policy` + sandbox + `exec`） | 策略声明式化 + 非交互模式 [src_009][src_013] |
| 需要工具执行级细粒度管控与本地模型路由 | Gemini CLI | Policy Engine、core 侧工具编排、本地模型路由 [src_014] |
| 任务可异步交付、以 PR 为交付物 | Copilot coding agent / Devin | 云端会话→计划变更→review；环境前置 setup [src_023][src_025] |
| 研究与可控实验（换模型/换接口做消融） | OpenHands / SWE-agent | 可插拔 agent + 内置评测 [src_001]；ACI 可配置 [src_005] |

---

## 七、局限与未公开部分

1. **闭源内部实现**：Cursor Agent、Devin、GitHub Copilot coding agent 的编排细节、上下文压缩算法、模型路由与训练侧方案均未公开；本文对其只记录文档暴露的外部行为 [src_024][src_025][src_023]。
2. **Codex 的上下文压缩与工具内部实现**：已抓取的配置文档说明策略与配置分层，但未描述压缩/截断算法 [src_009]；sandbox 细节已迁移至新文档域名，本文仅引用其指向关系 [src_031]。
3. **Devin 的架构信息最少**：抓取过程中部分文档路径返回 404，可用证据限于仓库 setup 流程与产品结构（Cloud/Desktop、Agent Command Center）[src_025][src_028]。
4. **指标外推限制**：论文中的 SWE-bench/HumanEvalFix 数值为特定基准与特定模型/脚手架组合下的结果 [src_004]；Claude Code 文档中的 token 数值被明确标注为示例量级 [src_020]。
5. **时效性**：本文基于 2026-11 抓取快照，产品的默认行为（自动压缩阈值、工具清单、环境选项）迭代较快 [src_020][src_018]。

---

## 八、参考文献

| 编号 | 文档标题 | URL |
|---|---|---|
| src_001 | OpenHands: An Open Platform for AI Software Developers as Generalist Agents（arXiv 摘要，ICLR 2025） | https://arxiv.org/abs/2407.16741 |
| src_003 | OpenHands 论文全文（arXiv HTML） | https://arxiv.org/html/2407.16741v3 |
| src_004 | SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering（arXiv 摘要） | https://arxiv.org/abs/2405.15793 |
| src_005 | SWE-agent 论文全文（arXiv HTML） | https://arxiv.org/html/2405.15793v3 |
| src_006 | OpenAI Codex CLI README | https://raw.githubusercontent.com/openai/codex/main/README.md |
| src_007 | openai/codex `docs/config.md` | https://raw.githubusercontent.com/openai/codex/main/docs/config.md |
| src_009 | Advanced Configuration（Codex 高级配置文档） | https://developers.openai.com/codex/config-advanced |
| src_012 | google-gemini/gemini-cli `docs/` 目录清单 | https://api.github.com/repos/google-gemini/gemini-cli/contents/docs |
| src_013 | openai/codex `docs/` 目录清单 | https://api.github.com/repos/openai/codex/contents/docs |
| src_014 | Gemini CLI core（`docs/core/index.md`） | https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/core/index.md |
| src_016 | Gemini CLI Subagents（`docs/core/subagents.md`） | https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/core/subagents.md |
| src_018 | How Claude Code works | https://code.claude.com/docs/en/how-claude-code-works.md |
| src_019 | Claude Code Sub-agents | https://code.claude.com/docs/en/sub-agents.md |
| src_020 | Explore the context window（Claude Code） | https://code.claude.com/docs/en/context-window.md |
| src_023 | About Copilot coding agent（GitHub Docs） | https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent |
| src_024 | Cursor Agent overview | https://cursor.com/docs/agent/overview |
| src_025 | Devin：Repository setup | https://docs.devin.ai/onboard-devin/repo-setup |
| src_028 | Devin Docs 索引（llms.txt） | https://docs.devin.ai/llms.txt |
| src_031 | openai/codex `docs/sandbox.md` | https://raw.githubusercontent.com/openai/codex/main/docs/sandbox.md |
