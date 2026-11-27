# 调研计划：主流 Coding Agent 技术架构对比

## 目标
对当前主流 Coding Agent（编码智能体）的技术架构做有依据的横向对比，重点维度：
1. 任务规划（planning / decomposition / verification loop）
2. 工具使用（tool interface、shell/file edit、MCP、权限模型）
3. 上下文管理（context window、compaction、检索、memory、subagent 隔离）
4. 扩展性与部署形态（CLI / IDE / 云沙箱 / 开源可自托管）

## 候选对象（先广后深）
- 闭源商用：Claude Code (Anthropic)、OpenAI Codex CLI / Codex 云代理、GitHub Copilot coding agent、Cursor Agent、Devin (Cognition)、Google Jules / Gemini CLI
- 开源可复现：OpenHands (原 OpenDevin)、Aider、Cline、SWE-agent / mini-swe-agent、Continue、Goose (Block)、Roo Code
- 学术基线：SWE-bench / SWE-agent 论文、Agentless（对比"不用 agent 也能刷榜"）

## 检索策略
- 优先官方文档、官方工程博客、GitHub README/架构文档、arXiv 论文
- 英文查询更易命中一手架构文档
- 每个来源都 fetch_document 存证，再写 notes

## 待验证的开放问题
- 各家是否有显式 planner？还是 ReAct 循环 + todo 列表？
- 上下文压缩策略差异（summarization / sub-agent 隔离 / 检索式）
- 工具权限与沙箱（容器 vs 本地、审批流）
- 是否有公开的评测数据（SWE-bench Verified、Terminal-Bench）
- "单 agent 深度循环" vs "多 agent 编排" 的权衡证据

## 产出
- notes/*.md 逐系统笔记 + notes/architecture_matrix.md 对比矩阵
- report.md：执行摘要 / 方法 / 对比矩阵 / 分维度深潜 / 权衡与趋势 / 参考
