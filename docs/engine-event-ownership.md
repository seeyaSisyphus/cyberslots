# EngineEvent 所有权与边界

> **状态：设计方案（尚未实施）**。本文件记录 2026-10-28 架构评审给出的类型分层方案与
> 迁移顺序，**当前代码仍是未分层的单一 `EngineEvent` 联合**；任何行为描述以代码为准。
> 落地顺序与红线见 `docs/agents/engine.md` 契约 480。

## 背景

`EngineEvent` 联合类型目前约 52 个变体，混合了：
1. **引擎事件**（真正的协议帧）
2. **主进程指令**（cron、remote、vision 等）
3. **产品状态**（tower、swarm 等）

这违反了文件头注释「nothing engine-specific leaks past this file」的意图。

## 类型分层

建议将 `EngineEvent` 拆分为三个独立联合：

### 1. EngineStreamEvent (引擎流)
纯粹的协议事件，代表引擎的实际行为：
- `turn.started` / `turn.ended`
- `text.delta`
- `tool.upsert` / `tool.result`
- `permission.request` / `permission.resolved`
- `usage.update`
- `thinking.update`
- `models.update`
- `modes.update`
- `commands.update`
- `background.task.*`
- `goal.*`
- `session.status`
- `session.meta`
- `error`

### 2. HostSessionEvent (主机会话)
主进程和 UI 产生的控制事件：
- `cron.enqueue`
- `remote.enqueue` / `remote.steer` / `remote.remove` / `remote.move`
- `vision.progress`
- `session.dispatching`
- `session.shadowRefusal`
- `session.noteAppended`
- `tower.snapshot`

### 3. ProductFeatureEvent (产品特性)
特定产品的功能事件：
- `tower.update` / `tower.members` (kimi 特有)
- `swarm.update` (kimi 特有)
- `thinking.promote` (omp narration)
- `usage.subagent-duration` (opencode v2)
- `subagents.conflict` (claude env)

## 迁移策略

**不更换 IPC 总线**，仅在类型层面区分：

```typescript
// 保留现有别名用于向后兼容
export type EngineEvent = EngineStreamEvent | HostSessionEvent | ProductFeatureEvent;

// 新代码使用细分类型
function handleEngineStream(event: EngineStreamEvent): void { ... }
function handleHostCommand(event: HostSessionEvent): void { ... }
```

## 消费点调整

### 需要修改的模块：
1. `SessionManager.onEngineEvent` - 按类别路由
2. `MessageStore.fold` - 只处理 EngineStreamEvent
3. `RemoteService.ingestEngineEvents` - 过滤非传输事件
4. `chatStore` - 分类型处理

## 验收标准

- [ 类型检查通过
- [ ] wire parity 测试通过
- [ ] IPC surface parity 测试通过
- [ ] 消息落库行为不变
- [ ] 回放测试通过

## 不做的事

- ❌ 不换 IPC 协议形状
- ❌ 不改折叠/落库顺序
- ❌ 不改远程事件顺序
- ❌ 不重写消费者
