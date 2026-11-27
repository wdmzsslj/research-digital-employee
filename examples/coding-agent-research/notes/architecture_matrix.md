# 证据笔记：Coding Agent 架构矩阵（快照 2026-11）

| 系统 | 形态 | 规划 | 工具接口 | 上下文 | 隔离/安全 | 扩展 |
|---|---|---|---|---|---|---|
| Claude Code | 终端/IDE/桌面/云端 harness | 三阶段循环 gather→act→verify，模型自决步数；plan mode 计划落盘 [src_018] | 5 类内置工具：文件/搜索/执行/网络/代码智能 [src_018] | CLAUDE.md+auto memory+MCP 工具名+skill 描述预加载；path-scoped rules 按需；自动压缩+保留清单；子代理独立上下文 [src_020] | local / cloud VM / remote control 三环境 [src_018] | skills、MCP、hooks、subagents [src_018] |
| OpenAI Codex CLI | 本地 CLI（含 exec 非交互）[src_006][src_013] | approval_policy 控制人机审批节点（例 on-request）[src_009] | shell 为主 + shell_environment_policy 控制环境变量暴露 [src_009] | AGENTS.md 规范（docs/agents_md.md）[src_013]；压缩细节未公开 | sandbox + approvals（docs/sandbox.md 指向 developers.openai.com/codex/security）[src_031]；sandbox_workspace_write.network_access [src_009] | mcp_servers、hooks（含 allow_managed_hooks_only）[src_009][src_007]；配置分层 profile [src_009] |
| Gemini CLI | 终端 CLI，packages/cli + packages/core [src_014] | core 负责 prompt 构造、工具编排、会话状态 [src_014] | 工具注册/解释/执行在 core；Policy Engine 细粒度控制 [src_014] | GEMINI.md 分层发现（cwd→项目根→home→子目录）+ @file 导入；chat history 压缩（称为信息无损）[src_014] | 工具本地执行需 sandboxing [src_014] | subagents、policy engine、local model routing、behavioral evals [src_014][src_012] |
| Cursor Agent | IDE sidepane | instructions(tools/model) 三件套；Projects 由 coordinator agent 规划并分派 [src_024] | 搜索/阅读(含图片)/编辑/shell/浏览器/图像生成/fetch rules/ask questions；无工具调用次数上限 [src_024] | 规则按需检索（Fetch Rules）[src_024]；内部压缩未公开 | checkpoints（本地、非 Git）[src_024] | rules、Projects [src_024] |
| GitHub Copilot coding agent | github.com / Mobile 云端 | 「提问→计划变更→review」同一会话 [src_023] | 未在已抓取文档中细化 | 未公开 | 平台侧托管 | 未公开 |
| Devin | Cloud + Desktop（Agent Command Center）[src_028] | 未公开 | 未公开（强调 repo setup/环境准备）[src_025] | 未公开 | 环境准备流程 [src_025] | 未公开 |
| OpenHands | 开源平台（MIT, ICLR'25）[src_001] | 平台支持实现新 agent 与多代理协作 [src_001] | 代码+命令行+浏览器交互 [src_001] | 未在摘要层面细化 | 沙箱化环境执行代码 [src_001] | 可插拔 agent、benchmark 集成 [src_001] |
| SWE-agent | 研究系统 | 单循环（ReAct 式）+ ACI | 为 LM 设计的 ACI：文件查看/搜索/编辑/执行，护栏与简洁反馈 [src_004][src_005] | 结构化短反馈控制历史增长 [src_005] | 容器内执行 | — |

关键量化：SWE-agent 在 SWE-bench pass@1 12.5%，HumanEvalFix 87.7% [src_004]。
Claude Code 上下文示例：预加载约 7.5k tokens（system prompt 4200 + memory 680 + env 280 + MCP 120 + skills 450 + CLAUDE.md 320+1800），压缩前 22,225 tokens，压缩后 17,095 [src_020]。
