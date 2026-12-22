# Chatbox Community Edition 技术设计文档

> Last updated: 2026-11

本目录包含 Chatbox Community Edition 的系统设计与技术决策文档，面向工程师和技术负责人。

## 文档目录

| 文档 | 描述 |
|------|------|
| [AI 供应商系统](./ai-providers.md) | 模型供应商注册表、OAuth 登录集成、模型类层级、能力声明、自建供应商 |
| [Provider 网络兼容性请求](./provider-networking.md) | 改善网络兼容性的跨平台传输矩阵、Desktop 主进程直连、relay 与取消边界 |
| [Cursor / OpenCode 订阅登录](./subscription-oauth-research.md) | 两个订阅产品的官方登录机制、Cursor 无私有 API 接入、OpenCode Zen / Go API Key 网关 |
| [思考控制（Reasoning Control）](./reasoning-control.md) | 思考控制支持条件判定（provider + 写死 model id）、effectiveProvider/apiStyle 映射、参数流转与请求侧兜底 |
| [Gemini 工具调用 Thought Signatures](./gemini-tool-call-thought-signatures.md) | Gemini 3 function calling 的 signature 规则、并行工具调用历史序列化、25 次暂停继续问题复盘 |
| [Gemini 流式错误拦截与重试安全](./gemini-stream-error-handling.md) | mid-stream 错误帧检测、MidStreamApiError 重试安全分类、网关范围决策与依赖升级维护清单 |
| [会话管理系统](./session-management.md) | 数据模型、模块拆分、新会话机制、线程历史、消息分叉 |
| [重新生成与编辑重发的列表跳动](./transcript-branch-scroll.md) | Virtuoso 下方行高变化的错误补偿、最小诊断与先到尾部再创建分支的顺序 |
| [聊天/工作模式分化](./chat-work-mode-split.md) | 在下方回答平铺回退、模式策略（mode-policy）、队列/steering 聊天禁用、生成中切分支、性能与兼容性决策 |
| [App 存储地图](./storage-map.md) | 业务分类、平台介质、关键 key、附件与备份范围 |
| [数据备份与恢复边界](./data-backup.md) | 设置入口可用状态、普通数据操作、V3 与 V1/V2 适配交付边界 |
| [局域网同步与故事 Agent 调研](./lan-sync-and-story-agent-study.md) | PC 与手机局域网同步方案、RP / 写作 Agent 能力、开源选型与分阶段计划（英文） |
| [局域网同步设计](./lan-sync-design.md) | 版本历史与冲突保留规则、安全写入、附件、配对与失败处理、模拟验证结果（英文） |
| [局域网同步内容指纹](./lan-sync-fingerprint.md) | 会话内容指纹的规范编码、字段取舍表、存储形态差异与初始会话识别（英文） |
| [局域网同步存储](./lan-sync-storage.md) | 同步数据的存储接口、原子写入、行状态、恢复副本、日志、备份导入与已检查版本号（英文） |
| [局域网同步引擎](./lan-sync-engine.md) | 手机与 PC 的同步流程、消息协议、冲突与删除保护、限制及随机历史测试（英文） |
| [应用内的局域网同步](./lan-sync-app.md) | 同步写入的加锁、忙碌判断、编辑保护、列表与界面刷新、启动修复及已知限制（英文） |
| [局域网同步连接](./lan-sync-connection.md) | 配对、证书固定、请求协议、PC 监听端的安全限制与测试范围（英文） |
| [局域网同步界面与自动同步](./lan-sync-screens.md) | 使用步骤、自动同步时机、批量删除确认、早期版本恢复与已知限制（英文） |
| [同步图片与文件](./lan-sync-attachments.md) | 局域网同步中图片、附件的传输规则、消息与限制（英文） |
| [同步角色](./lan-sync-characters.md) | 局域网同步中“我的 Copilot”（含角色卡）的规则、存储与限制（英文） |
| [同步文件夹](./lan-sync-folders.md) | 局域网同步中文件夹（项目）与会话归档的规则（英文） |
| [角色卡与世界书](./character-cards-and-lore.md) | 角色卡导入为 Copilot、世界书触发规则、数据结构与限制（英文） |
| [故事记忆](./story-memory.md) | 场景摘要、每条回复的故事状态与运行中更换开场白的规则（英文） |
| [免安装 Windows 版](./lan-sync-windows.md) | 生成 Windows 文件夹版的脚本、使用说明与测试范围（英文） |
| [Android 应用](./android-app.md) | 本 fork 的 Android 构建、签名与更新、原生插件、隐私边界与测试记录（英文） |
| [DeepSeek 对话导入](./deepseek-import.md) | ZIP/链接双入口、分支与附件转换和部分导入边界 |
| [工具步间上下文压缩](./mid-run-compaction.md) | 生成分段、分支归属、摘要边界与步间上下文替换 |
| [Session Attachment RAG 评测](./session-attachment-rag-eval.md) | 大文件问答 RAG 的模型工具调用评测、真实 Chatbox 流程与 fixture 策略 |
| [工具与集成系统](./tools-and-integrations.md) | MCP 服务器、Web 搜索、内置工具集、Tool 构建 |
| [Agent 文件编辑工具调研](./agent-file-editing-research.md) | 开源 edit 协议演进、Chatbox 当前实现、并发与容错边界、改进顺序和评测设计 |
| [Chatbox Virtual CLI](./chatbox-virtual-cli.md) | 内置 Skill 的应用操作命令、权限边界、异步生图与会话 follow-up |
| [Agent Skills 技术设计](./agent-skills.md) | Skills 发现/解析、IPC 通道、上下文注入与会话级配置 |
| [Agent Soul 与 Memories](./agent-soul-memories.md) | 全局人格文档、智能体记忆、冻结快照与 prompt cache 稳定性设计 |
| [Chat 代码执行](./code-execution.md) | Agent Mode、Code Execution 工具集、SandboxProvider 抽象、会话隔离 |
| [移动端本地工作模式](./mobile-work-mode.md) | RN 本地 JavaScript 沙箱、文档产物、按需工具加载与系统权限 |
| [Windows 原生代码执行](./windows-sandbox.md) | Windows 代码执行根因分析、SRT/Codex 方案对比、当前最小原生支持（放弃隔离）与未来强隔离演进 |
| [构建与部署](./build-and-deployment.md) | 构建工具链、依赖管理、签名打包、CI/CD |
| [自动更新系统](./auto-updater.md) | electron-updater 机制、状态管理、Feed URL Fallback、本地测试方法 |
| [错误日志](./sentry-error-reporting.md) | 不再上报错误；错误只写入本地日志的内容与限制（英文） |
| [使用情况追踪](./analytics.md) | 本 fork 已移除的使用情况追踪、仍会发给 Chatbox 服务器的请求及防回归测试（英文） |
| [Windows ARM64 libsql 原生模块](./libsql-win32-arm64.md) | 自编译二进制的来源、构建与校验 |
| [VibeDrop HTML 发布](./vibedrop-publish.md) | 跨仓发布链路、鉴权、可见性、内容审核和运行时依赖的实施记录 |

## 文档定位

- **本目录**（`docs/technical/`）：**怎样**设计的？技术架构与决策记录
- **实现文档**（`docs/`）：**怎样**实现的？开发指南和代码规范

## 如何维护

每个文档都包含 `Last updated: YYYY-MM` 标记。当系统设计发生变化时：

1. 更新相关文档内容
2. 更新该文档的 `Last updated` 时间戳
3. 如果涉及多个文档，同时更新所有相关文件
4. 提交 commit 时说明变更原因
