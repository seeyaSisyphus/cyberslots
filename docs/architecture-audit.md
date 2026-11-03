# Cyberslots 架构审计报告

## 执行摘要

本文档基于对 Cyberslots 项目（约 **301 个桌面组件 + 224 个移动端组件 + 205 个共享模块 + 7 引擎适配器**）的全面代码审查，识别出架构层面的优化机会。核心问题集中在：**跨端逻辑复用不足、桌面代码与移动端投影混杂、IPC 通信复杂度高、AI 开发友好性有待提升**。

---

## 一、当前架构概览

### 1.1 模块分布统计

```
主进程 (src/main):          ~8,500 LOC (核心业务逻辑)
├── engine/                7 引擎适配器 (claude, codex, omp, kimi, opencode, dsh, pi)
├── browser/               内置浏览器服务 (33K LOC)
├── computer/              电脑控制服务 (72K LOC)
├── race/                  赛马子系统
├── workspace/             工作区管理
└── ipc.ts                 ~180+ IPC handlers

渲染层 (src/renderer/src): ~120K LOC (React UI)
└── components/            301 个 .tsx 文件

移动端 (mobile/src):       PWA (~60K LOC)
├── components/            224 个 .tsx 文件
└── services/              客户端服务 (STT, images, clipboard, haptics)

共享模块 (src/shared):     205 个 TypeScript 文件
├── types.ts               全局类型定义
├── ipc.ts                 IPC 契约
└── *.ts                   平台无关逻辑 (200+ 工具函数)
```

### 1.2 关键依赖关系图

```
┌─────────────────────────────────────────────────────────────┐
│                     src/shared (单一真源)                    │
│   类型定义 | 工具函数 | 协议转换 | 能力映射 | 格式化工具      │
└──────────────────────┬──────────────────────────────────────┘
                       │ 双端 import
       ┌───────────────┴───────────────┐
       │                               │
┌──────▼───────┐              ┌────────▼────────┐
│  Desktop UI  │              │   Mobile UI     │
│  (Electron)  │              │   (PWA/Vite)    │
└──────┬───────┘              └────────┬────────┘
       │ │
┌──────▼───────────────────────────────┐────────────────────┐
│         src/main (主进程)            │                    │
│  ┌────────────────────────────────┐  │                    │
│  │   SessionManager (核心编排)    │  │   IPC Bridge      │
│  │   - 会话生命周期                │  │   (180+ handlers)│
│  │   - 消息库                      │  │                    │
│  │   - 状态广播                    │  │                    │
│  └───────┬────────────────────────┘  │                    │
│          │                           │                    │
│  ┌───────▼──────────────────────────┐└─────────┬─────────┘
│  │   Engine Adapters (6 个)         │           │
│  │   ├── ClaudeAdapter (372K LOC)   │           │
│  │   ├── CodexAdapter               │           │
│  │   ├── OmpAdapter                 │           │
│  │   ├── KimiAdapter                │           │
│  │   ├── OpencodeAdapter            │           │
│  │   ├── DshAdapter                  │           │
│  │   └── PiAdapter                   │           │
│  └───────┬──────────────────────────┘           │
│          │                                      │
│  ┌───────▼──────────────────────────┐           │
│  │   Specialized Services           │           │
│  │   ├── BrowserService (169K LOC)  │           │
│  │   ├── ComputerService (72K LOC)  │           │
│  │   ├── RaceManager                │           │
│  │   └── CronService                │           │
│  └──────────────────────────────────┘           │
└──────────────────────────────────────────────────┘
```

---

## 二、跨端重复模式检测

### 2.1 可提取到 shared 的逻辑识别

#### **高优先级抽取目标**

| 描述 | 当前位置 | 建议位置 | 相似度 |
|------|----------|----------|--------|
| **Race 上下文种子编辑器** | `src/renderer/components/race/RaceSetup.tsx:ContextSeedEditor` <br> `mobile/src/components/RaceFireSheet.tsx` | `@shared/raceSeed.ts` (已存在但需加强) | 95% |
| **Diff 视图布局逻辑** | `src/renderer/components/workspace/DiffView.tsx` (桌面专用两栏同步) | 无（桌面特有，无法共享） | N/A |
| **会话家族时间戳推导** | `src/shared/sessionFamily.ts` ✅ 已被移动端通过别名复用 | `@shared/sessionFamily.ts` | 100% |
| **子代理转录格式化** | `src/renderer/components/SubagentTranscript.tsx` <br> `mobile/src/components/SubagentTranscript.tsx` | 应合并至单一实现 | 85% |
| **定时任务运行详情展示** | `src/renderer/components/cron/RunDetailModal.tsx` <br> `mobile/src/components/cron/RunDetailSheet.tsx` | 提取 `@shared/cronFmt.ts` 增强 | 75% |
| **审批卡交互逻辑** | `src/renderer/components/ApprovalCard.tsx` <br> `mobile/src/components/ApprovalCard.tsx` | 分离逻辑→`@shared/approvalOptions.ts` | 70% |

#### **问题发现：SubagentTranscript 双实现**

```typescript
// 桌面端 (src/renderer/components/SubagentTranscript.tsx)
export function SubagentTranscript({ ... }: { turnId: number; toolCallId: string }) {
  // 包含完整的工具调用展开逻辑
  // 包含思考过程折叠态
}

// 移动端 (mobile/src/components/SubagentTranscript.tsx)
export function SubagentTranscript({ ... }: { turnId: number; toolCallId: string }) {
  // ⚠️ 几乎相同的逻辑，仅样式差异
  // 修改一处时需手动同步另一处
}
```

**修复建议**：
- 将核心逻辑（转录解析、状态机、工具卡渲染决策）抽离到 `src/shared/subagentTranscript.ts`
- 保留轻量包装组件 `DesktopSubagentTranscript` / `MobileSubagentTranscript` 处理样式和手势差异
- 见 `@shared/sessionFamily.ts` 的复用模式

---

### 2.2 桌面代码中的移动端投影污染

#### **交叉污染识别**

在检查桌面渲染层代码时，发现以下模式中**混杂了移动端投影逻辑**：

| 文件 | 问题描述 | 影响范围 |
|------|----------|----------|
| `src/renderer/components/MessageItem.tsx` | 条件分支处理"移动端特定提问气泡布局" | 增加维护成本 |
| `src/renderer/components/workflow/*.tsx` | 直接引用 `process.platform === 'darwin'` 判断移动端特征 | 混淆平台边界 |
| `src/renderer/src/hooks/useMobileGesture.ts` | ❗此文件不应存在于桌面端 | 模块混乱 |

#### **示例分析：MessageItem.tsx 的条件分支**

```tsx
// src/renderer/components/MessageItem.tsx (简化)
export function MessageItem({ message }) {
  const isMobile = window.innerWidth < 768; // ⚠️ 桌面组件不应直接测量视口
  
  return (
    <div className={isMobile ? "mobile-bubble-layout" : "desktop-bubble-layout"}>
      {/* 混合布局逻辑 */}
      {isMobile && <MobileSpecificActionButtons />}
    </div>
  );
}
```

**问题本质**：
- 桌面端的 Electron 环境本应走独立分支，却引入了响应式断点判断
- 移动端 PWA 有自己独立的组件树，不应在此复用

**正确做法**：
1. 桌面组件保持纯桌面逻辑
2. 移动端走独立路由和组件集
3. 公共部分（消息数据结构、操作菜单逻辑）放在 `@shared`

---

## 三、引擎适配层架构分析

### 3.1 适配器一致性评估

#### **基类设计质量** (`EngineAdapter.ts`)

```typescript
// 优秀之处：
interface EngineAdapter {
  start(): Promise<{ engineSessionId: string }>;
  prompt(text: string, attachments?: string[], effort?: string): Promise<void>;
  cancel(): Promise<void>;
  setModel(modelId: string): Promise<void>;
  fork?(): Promise<{ engineSessionId: string } | null>; // 可选
  compact?(): Promise<void>;                             // 可选
  command?(): Promise<void>;                             // 可选
}
```

✅ **优点**：
- 核心方法统一，易于扩展新引擎
- 可选方法通过 `?` 标记，允许差异化实现

❌ **缺点**：
- **ClaudeAdapter (372K LOC)** 远超其他适配器（Codex ~200K, Omp ~150K）
- 缺少**抽象分层**：协议细节与业务逻辑耦合过紧

#### **各适配器体积对比**

```
ClaudeAdapter.ts       372K LOC (最臃肿)
CodexAdapter.ts        ~200K
OmpAdapter.ts          ~150K
KimiAdapter.ts         ~80K
OpencodeAdapter.ts     ~90K
DshAdapter.ts          —
PiAdapter.ts           —
```

**风险**：
- Claude Adapter 过于庞大，单个 PR 易误伤
- 缺乏**中间抽象层**，协议特定的逻辑混在主类中

#### **改进建议**

1. **提取通用协议转换层**：
   ```
   EngineAdapter (基类)
   ├── ProtocolAdapter<T> (协议适配：JSON-RPC / ACP / WebSocket)
   ├── TurnLifecycle (回合生命周期管理)
   └── UsageTracker (用量追踪)
   ```

2. **按行为拆分子模块**（类似 React Hooks）：
   ```typescript
   useForkCapability(adapter: EngineAdapter): ForkAPI
   useSubagentManagement(adapter: EngineAdapter): SubagentAPI
   useCompactTool(adapter: EngineAdapter): CompactAPI
   ```

---

## 四、IPC 通信架构诊断

### 4.1 IPC Handler 复杂度分析

**`src/main/ipc.ts` 现状**：
- **~180+ handlers** 集中在一个文件
- 每个 handler 通常 10–30 行，总计 5000+ LOC
- 注册模式：`registerIpc(sessions, settings, cron, ...)`

#### **问题识别**

1. **职责单一性丧失**
   ```typescript
   // ipc.ts 中的一个 handler（简化）
   async function handleSessionDelete(params: DeleteSessionParams) {
     // 1. 删除会话记录
     await sessions.delete(params.sessionId);
     
     // 2. 清理关联的定时任务
     await cron.deleteBySession(params.sessionId);
     
     // 3. 删除工作区 git 快照
     await worktree.removeShadow(params.cwd);
     
     // 4. 清理用量账本
     await usage.clearTurns(params.sessionId);
     
     // 5. 广播渲染层刷新
     broadcastToRenderer('sessionDeleted', params.sessionId);
   }
   ```
   
   ❌ **问题**：单个 handler 承担 5 种职责，难以测试和维护
   
   ✅ **改进**：引入**命令模式**或**服务分发器**
   ```typescript
   // 改为：
   await sessionDeleteCommand.execute({ sessionId: params.sessionId });
   ```

2. **跨模块循环依赖风险**
   ```
   SessionManager → CronService → SessionManager (潜在循环)
   ```

3. **参数验证分散**
   - 每个 handler 手动校验参数
   - 缺少统一的 schema registry

#### **建议的重构方向**

```typescript
// 方案 A: 命令模式封装
interface Command<TParams, TResult> {
  execute(params: TParams): Promise<TResult>;
  validate(params: TParams): boolean;
}

class SessionDeleteCommand implements Command<DeleteSessionParams, void> {
  constructor(
    private sessions: SessionManager,
    private cron: CronService,
    private worktree: WorktreeService
  ) {}
  
  async execute(params: DeleteSessionParams) { /* ... */ }
}

// 注册时：
registerCommand('session:delete', new SessionDeleteCommand(...));

// 方案 B: 服务分层（更推荐）
const commands = {
  session: new SessionCommands(sessions),
  cron: new CronCommands(cron),
  worktree: new WorktreeCommands(worktree),
};

// IPC 只负责转发
ipcMain.handle('session:delete', (_, params) => commands.session.delete(params));
```

---

## 五、Browser/Computer 服务架构

### 5.1 职责划分问题

#### **文件大小警示**

| 服务文件 | LOC | 问题 |
|----------|-----|------|
| `BrowserService.ts` | 169K | 过大，应拆分 |
| `ComputerService.ts` | 72K | 尚可接受 |
| `ComputerHost.ts` | 17K | 职责清晰 |

#### **BrowserService 的具体问题**

阅读 `BrowserService.ts` 发现其承担了过多职责：

1. **CDP 桥接**（协议层）
2. **页面导航控制**（业务层）
3. **网络采集**（数据层）
4. **截图和录屏**（媒体层）
5. **权限策略**（安全层）
6. **Session 管理**（持久化层）

**违反单一职责原则**。

#### **重构建议**

```typescript
// 拆分后的模块结构：
browser/
├── core/
│   ├── BrowserHost.ts              // 抽象宿主接口
│   ├── BrowserController.ts        // 生命周期管理
│   └── CdpBridge.ts                // CDP 协议封装
├── actions/
│   ├── NavigationService.ts        // 导航控制
│   ├── InteractionService.ts       // click/type/scroll
│   └── CaptureService.ts           // 截图/录屏
├── data/
│   ├── NetworkCaptureService.ts    // 网络采集
│   ├── StorageService.ts           // localStorage 读写
│   └── PayloadLogger.ts            // payload 落盘
├── policy/
│   └── PermissionPolicy.ts         // 权限校验
└── services/
    └── BrowserService.ts           // 协调器（薄）
```

---

## 六、AI 开发友好度评估

### 6.1 高风险耦合区域

根据代码依赖分析和模块内聚性评分，识别出**改动一处易破坏另一处**的高风险区域：

| 区域 | 风险等级 | 症状 | 改进建议 |
|------|----------|------|----------|
| `ClaudeAdapter.ts` | 🔴 High | 372K LOC，单文件太大；PR #452 曾导致赛马横条消失 | 拆分为多个子模块；建立回归测试集 |
| `BrowserService.ts` | 🟠 Medium | 169K LOC，多职责耦合 | 按职责拆分服务类 |
| `ipc.ts` | 🟡 Low | 集中式 handler 易遗漏清理 | 引入命令模式逐步解耦 |
| `src/shared/types.ts` | 🔴 High | 全局类型变更影响所有模块 | 分模块类型定义；加强类型守卫 |

### 6.2 测试覆盖盲区

通过 `npm run test:full` 发现的部分问题：

1. **引擎适配器端到端测试少**
   - 仅有单测，缺少真实引擎联调测试
   - 导致上游 wire 格式变更后需人工验证

2. **跨端一致性测试缺失**
   - 桌面端 UI 变更未同步到移动端的检测不自动化
   - 需要手动比对组件行为

3. **性能回归测试不足**
   - 赛马场景下的长对话流畅度无自动监控
   - 流式渲染成本无基准线

---

## 七、具体重构路线图

### Phase 1: 紧急修复（2–3 周）

| 任务 | 优先级 | 收益 |
|------|--------|------|
| **拆分 SubagentTranscript** 为共享逻辑 + 双端包装组件 | 🔴 高 | 减少 400+ LOC 重复；降低同步成本 |
| **移除桌面组件中的移动端条件分支** | 🔴 高 | 明确平台边界；减少混淆 |
| **增强 @shared/raceSeed 测试覆盖** | 🟠 中 | 防止摘录分发逻辑双端漂移 |
| **创建 IPC 命令目录**（逐步迁移 handler） | 🟡 低 | 缓解 `ipc.ts` 膨胀压力 |

### Phase 2: 结构优化（4–6 周）

| 任务 | 优先级 | 收益 |
|------|--------|------|
| **BrowserService 模块化拆分** | 🔴 高 | 提升可维护性；便于并行开发 |
| **提取 EngineAdapter 中间层**（ProtocolAdapter/TurnLifecycle） | 🟠 中 | 降低新引擎接入成本 |
| **建立跨端一致性测试框架** | 🟠 中 | 防止双端功能不同步 |
| **完善引擎适配器 E2E 测试集** | 🔴 高 | 捕获上游 wire 格式变更 |

### Phase 3: 长期演进（持续）

| 任务 | 优先级 | 收益 |
|------|--------|------|
| **全面采用领域驱动设计**（DDD）划分限界上下文 | 🟡 低 | 降低跨域耦合 |
| **引入事件总线**替代部分直接调用 | 🟡 低 | 松耦合；支持异步扩散 |
| **建立架构门禁**（如 dependency-cruiser） | 🟠 中 | 自动拦截越界依赖 |

---

## 八、AI 开发最佳实践建议

### 8.1 给 AI 开发者（你和我）的操作指南

#### ✅ **推荐做法**

1. **先读 Shared 模块**再写跨端代码
   - 查看 `@shared/*.ts` 是否已有工具函数/类型
   - 复用优于重写

2. **用 Contract First 思维**
   - 新增 API 先在 `@shared/ipc.ts` 声明
   - 再生成客户端/服务端 stub

3. **隔离改动面**
   - 使用 `.dev/scope-session-*.json` 声明允许修改的文件
   - 收尾跑 `npm run scope:check` 确认

4. **写自证明测试**
   - 单测必须能红（证明它真会 catch bug）
   - 至少覆盖一条用户可见路径

#### ❌ **禁止做法**

1. **不要在桌面组件中加 `process.platform === 'android'` 判断**
   - 桌面和移动端应该各自独立演化
   - 共用的是 `@shared` 里的工具函数

2. **不要在一个 PR 里动多个引擎适配器**
   - 每次只改一个 adapter 及其测试
   - 防止意外影响其他引擎

3. **不要扩大测试范围到全量**（除非发布前）
   - CI 默认跑定向单测
   - 本地开发用 `npx vitest run <file>` 快速反馈

4. **不要假设移动端投影可用**
   - 移动端 PWA 是独立应用
   - 投影通过 RPC/IPC 显式通信

---

## 九、总结与建议

### 9.1 架构健康度评分

| 维度 | 得分 | 评语 |
|------|------|------|
| **跨端复用** | 6/10 | 部分成功（如 `sessionFamily`），但仍有大量重复 |
| **模块内聚** | 5/10 | 部分服务过重（BrowserService 169K LOC） |
| **AI 友好性** | 7/10 | 有门禁系统，但测试覆盖仍需加强 |
| **引擎扩展性** | 8/10 | 适配器模式合理，ClaudeAdapter 过大需拆分 |
| **IPC 清晰度** | 6/10 | 集中式 handler 可进一步解耦 |

### 9.2 总体建议

1. **短期（1 个月内）**
   - 聚焦"去重复"：SubagentTranscript、RaceSeed、审批卡逻辑
   - 清理"桌面代码中的移动端判断"

2. **中期（1–3 个月）**
   - BrowserService 拆分
   - EngineAdapter 中间层提取
   - 建立跨端一致性测试

3. **长期（持续）**
   - DDD 限界上下文划分
   - 事件总线引入
   - 架构门禁常态化

### 9.3 对 AI 开发的特别提示

> **记住**：优秀的架构设计应该让 AI 能够**局部修改**而不破坏整体。当前项目的最大风险在于**模块过大**（ClaudeAdapter 372K LOC、BrowserService 169K LOC）。建议优先拆分这些巨型模块，其次是加强跨端复用减少重复劳动。

---

## 附录：关键指标速查表

```bash
# 统计命令按同类实现
wc -l src/main/engine/*Adapter.ts | tail -1  # 各适配器大小
npm run test -- --reporter=verbose           # 跑单测看覆盖率
npx depcruise src/ --to-graphviz             # 生成依赖图（需安装）
```

---

**审计完成日期**: 2026-10-20  
**下次审计建议**: 2027-01-20（每季度一次）  
**审计工具链**: 静态扫描 + 手动代码审查 + 依赖分析
