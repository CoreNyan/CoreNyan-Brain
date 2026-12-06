# CoreNyan-Brain

CoreNyan（小可）的认知与推理中枢，负责多渠道对话运行时、上下文记忆与好感度系统、工具规划循环、心跳生理状态机与提示词模板编排。

## 目录结构

- `app.js` — Brain 主入口与 Redis 事件/RPC 订阅引导
- `src/channels/` — 多渠道对话运行时（Telegram / 通用注册频道消息聚合、并发打断与气泡投递）
- `src/chat/` — Matrix CHAT 原生对话运行时、任务状态与恢复机制
- `src/core/agent/` — 对话策略规划器（`conversation-policy.cjs`）、工具契约与按需发现（`tool-contract.cjs`）、多步推理循环（`turn-runner.cjs`）
- `src/core/heartbeat/` — 生理作息（Awake / Dormancy）、精力/心情/好奇心曲线与定时自主行为
- `src/core/memory/` — 上下文时间线、长期记忆召回、私人日记与思绪沉淀
- `src/core/affection/` — 社交关系识别与好感度观察器
- `src/core/prompt/` — 基于 Proxy 热重载的模板与目录加载器（`templates.cjs`）
- `src/client/llm/` — 多模型预设路由、自动降级与原生/文本双协议工具调用适配
- `prompts/` — 所有系统提示词模板与分场景目录（支持运行时热重载）
- `lang/` — 运行时文案与提示语配置
- `config/` — 非敏感运行时策略配置（如表情礼仪、历史窗口、人物召回阈值）

## 快速配置

复制 `config.example.json` 为 `config.json` 并填入你的 Redis、模型预设和渠道配置；本仓库不包含任何私有凭证、数据库、个人记忆库（`memory-vault/`）或私有技能文档（`skills/`）。
