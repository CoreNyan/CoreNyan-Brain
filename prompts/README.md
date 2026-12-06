# CoreNyan 提示词

所有模型任务的提示词正文、公共片段和文本组合模板统一在这个目录。代码负责选任务、准备数据和调用模型；文字内容与排列顺序由模板管理。

## 常用入口

| 类型 | 编辑位置 |
| --- | --- |
| 聊天原始系统提示词 | `system-prompt.txt`（保留用户原文） |
| 聊天组装 | `chat/system.txt`、`chat/request-system.txt`、`chat/request-user.txt` |
| QQ/MC 聊天上下文 | `chat/qq-context.txt`、`chat/qq-system.txt` |
| 记忆随记、日记 | `memory/write.txt` → `memory/instruction.txt` |
| 长资料提取、汇总 | `memory/extract.txt`、`memory/merge.txt` |
| Skill 整理 | `memory/skill.txt` |
| 日常随记 | `memory/thought.txt` |
| 主动活动、休息提醒 | `heartbeat/` 与 `catalog/heartbeat.json` |
| 工具发现、使用指南 | `catalog/tool-workflows.json`、`tool-workflows/`、`tools/` |
| 关系印象、警告回复 | `affection-observer/`、`relationship/`、`relationship-warning/` |
| 内容管理、刷屏分析 | `catalog/abuse-moderation.json`、`flood-review/`、`moderation/` |
| 视觉识图 | `vision-prompt.txt`、`vision/` |
| 绘图与编辑 | `image/` |
| SIT、FreeCore、动画、视频 | `platform/` |
| 小黑盒创作 | `heybox/`、`heybox-creation/` |
| 旧 runtime 提示词 | `legacy/`，完整调用索引见 [INDEX.md](INDEX.md) |

`catalog/` 连接原来的业务键与文本文件；短标签和工具 ID 等常量仍集中保存在 JSON。`lang/` 留给界面、日志与工具结果消息，模型提示词已迁出。工具注册表和权限策略仍由原模块管理。

## 引用和变量

```text
{doc-persona-style.md}

{memory/instruction.txt}

本轮资料：{{input}}
```

- `{文件名.md}`、`{文件名.txt}` 引用文档或模板，支持中文文件名、相对目录、嵌套引用；原有 `{不带扩展名的文档名}` 也可用。
- 先在 `prompts/` 找，再在 `skills/` 找。建议模板使用带目录的路径，避免同名歧义。
- `{{变量}}` 和显式传入的 `{变量}` 填入运行数据；旧 `{0}`、`{1}` 位置参数仍兼容。
- JSON 花括号保持原样。消息、附件、工具结果作为变量填入后不再展开引用。
- 缺失文档、循环引用、越出文档目录会报出具体错误。
- TXT 每次组装读取；catalog 缓存一秒，下次读取自动更新。改模板无需重启服务。

人设原文仍在 `skills/doc-persona-style.md`，外观文档仍在 `skills/04-corenyan-system/corenyan-appearance.md`，模板引用它们，不复制出第二个人设版本。已有配置指定的聊天、视觉模板路径继续兼容。

记忆和日记写作模板在开头引入小可人设，按第一人称随记书写；资料提取和 Skill 整理保持技术写法。此次未改写用户的人设、聊天原始模板或视觉原始模板。

Gateway 的模型相关模板也放在这里，通过 Brain 的固定模板 RPC 组装；Gateway 不挂载 Brain 源码或私有数据。
