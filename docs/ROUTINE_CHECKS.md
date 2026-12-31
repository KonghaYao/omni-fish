# 常规检查

## Compact 效率检查

每次改动长期记忆、上下文注入或清空 Omni 上下文后，检查下面这些项：

- [ ] `.omni-memory.json` 的 `compact` 只保留用户长期信息、长期偏好/约定、重要项目背景；没有助手/后台的实现细节、代码/版本/提交/测试/CI、临时进度、报错、工具流水或助手派发规则。
- [ ] compact 目标 600–1200 字、硬上限 2000 字；没有重复条目、过期状态或已完成的临时任务。
- [ ] 缺少用户原话时，compact 没有把 omni 的转述冒充成用户原话。
- [ ] `delegate_task` 任务清单由宿主生成并放在衔接提示里注入，不依赖 omni 自己输出。
- [ ] 任务清单的选择符合预算：运行中任务优先，再用最近完成/失败任务补足；最多 5 条、任务部分 1200 字，不包含 result/progress/error 堆栈。
- [ ] 长任务的关键要求能从任务清单或 compact 中找回；compact 压缩失败或超长时旧记忆没有被覆盖。
- [ ] 清空/重建上下文后，新会话只注入：system prompt（含设备标签）→ 长期记忆 compact → 衔接提示（任务清单 + 继续提示）；不注入最近原始对话。
- [ ] 同毫秒记录的压缩边界整组纳入，未出现边界条目既没压缩也不再注入的情况。

## 上下文分布与压缩触发检查

- 上下文段顺序：system prompt（含用户端设备标签）→ 长期记忆 compact → 衔接提示（宿主生成的 delegate_task 任务清单 + 继续提示）。**不注入最近原始对话。**
- 预算：compact 目标 600–1200 字、上限 2000 字；任务清单最多 5 条 / 1200 字；用户端设备标签只有一行（约 33–37 个字符）；衔接提示只有一小段。
- 压缩触发条件：实时上下文用量达到 80%；优先取服务端 metrics 的 `kv_cache_length`/`context_tokens`，缺失时用本地 token 估算。不再以消息条数/最近 16 条/至少 8 条作为阈值。
- 调度时机：实时指标达到 80% 时触发；在后台启动 subagent compact。成功后清掉 compact 边界之前的 transcript，并用 compact 重建 MiniCPM 会话。通话结束/连接关闭时也会后台补写 compact（不清理 transcript）。
- 检查 `/api/omni-fish/v4/status`：看 `context.percent/source/usedTokens/capacityTokens`、`memory.compactChars/compactedThrough/compactions`、transcript 和 tasks；确认 80% 自动整理线、百分比来源和压缩失败时旧记忆是否保留。
- 消息详情卡片顶部必须显示上下文百分比和 80% 标记线。
- 压缩失败/空结果/超过 2000 字时不覆盖旧 compact，也不推进游标。
