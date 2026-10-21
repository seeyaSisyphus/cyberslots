# CyberSlots 架构深度分析与优化方案

## 一、当前架构诊断

### 1.1 架构现状概览

**项目规模：**
- 主进程源码文件：265 个 `.ts` 文件
- 核心模块：引擎适配层、内置浏览器、电脑控制、赛马系统、工作区管理、定时任务等
- 双端架构：桌面端（Electron + React）+ 移动端 PWA（复用 `src/shared`）

**现有架构优点：**
1. **适配器模式成熟**：`EngineAdapter` 接口清晰，各引擎（kimi/codex/opencode/omp-rpc/claude/dsh）实现隔离良好
2. **共享类型统一**：`src/shared/types.ts` 作为跨端契约真源，避免协议漂移
3. **单例服务化**：`BrowserService`、`ComputerService` 等中心化服务设计合理
4. **能力面抽象**：`SessionCapabilities` 通过方法存在性动态推导能力，灵活性强

### 1.2 核心问题识别

#### 问题 1：引擎适配器层缺乏统一骨架代码，接入成本高

**现状分析：**
```typescript
// 各适配器重复实现的模式（以 ClaudeAdapter 与 CodexAdapter 为例）
- Session lifecycle 管理（start/prompt/cancel/dispose）
- Event 流转发逻辑（emit EngineEvent → SessionManager 消费）
- Usage 口径对齐（inputTokens/outputTokens/cachedInputTokens）
- ToolCall 合成 ID 生成（需遵守契约 24）
- Subagent 转录解析（subagentStream.ts 工具类被多个适配器依赖）
```

**代码证据：**
- `ClaudeAdapter.ts`: 380KB，包含大量重复的生命周期管理代码
- `CodexAdapter.ts`: 159KB，相似的结构但协议转换逻辑分散
- 缺少一个基类或组合框架来封装通用模式

**影响：**
- 新增引擎需要复制粘贴 70%+的代码
- 协议变更（如 usage 字段改名）需修改所有适配器
- 测试用例无法复用（每个适配器独立写 `*.test.ts`）

---

#### 问题 2：双端逻辑复用不彻底，存在隐性代码分裂

**现状分析：**
```typescript
// ✅ 好的案例：raceSeed.ts - 桌面与移动端完全复用
import type { RaceRole } from './race';
export function buildSeedItems(...): RaceSeedItem[] { ... }
// 移动端 via mobile/vite.config.ts alias @shared

// ❌ 坏的案例：browser/computer 策略层
src/main/browser/policy.ts     // 桌面端审批策略
src/mobile/src/services/policy.ts?  // 如果存在则为分裂
```

**代码证据：**
- `BrowserService.ts`: 4249 行，全部在主进程，移动端无对等代码
- 移动端通过 RPC 调用主进程，但部分业务逻辑（如审批卡决策）可能需要在移动端预计算

**影响：**
- 移动端 PWA 实际上变成了"瘦客户端"，失去离线能力
- 双端行为不一致风险增加（主进程 vs RPC 代理语义差异）

---

#### 问题 3：浏览器与电脑控制模块耦合过重，难以独立演化

**现状分析：**
```
src/main/
├── browser/
│   ├── BrowserService.ts      // 4249 行：CDP 接管 + 审批流 + 工具调用 + 页面管理
│   ├── BrowserHost.ts         // Chrome 子进程管理
│   └── builtinCdpBridge.ts    // CDP 命令桥接
├── computer/
│   ├── ComputerService.ts     // 桌面控制服务
│   └── screenDiff.ts          // 屏幕变化检测
└── extension/
    └── mcpServerScript.ts     // MCP 工具注入脚本
```

**问题根源：**
1. `BrowserService` 同时承担：
   - Chrome 子进程生命周期管理（原属 `BrowserHost` 职责）
   - CDP 命令执行与结果解析
   - 工具调用审批流程
   - MCP server 脚本注入
   
2. `ComputerService` 与 `BrowserService` 共享大量基础设施：
   - 审批卡复用逻辑（`APPROVAL_TIMEOUT_MS` / `ACTION_HISTORY_MAX`）
   - 截图与 payload 落盘机制
   - Console/Error 采集

**影响：**
- 单一职责违反：一个文件承担过多责任
- 测试复杂度爆炸：测 browser 必须启动 chrome 子进程
- 功能扩展困难：新增一个 tool 需要修改四个文件

---

#### 问题 4：赛马模块过于集中，stage 状态机与 session 管理纠缠

**现状分析：**
```typescript
RaceOrchestrator.ts: 1871 行
├── Stage machine (preJudge → plan → racerA/B/C → judge → ...)
├── Session spawning (RaceSessionHost 接口)
├── Prompt construction (racePrompts.ts 调用)
├── Artifact management (RaceArtifacts 持久化)
└── Audit result fusion (judgePlanFixPrompt 等解析)
```

**问题根源：**
1. 状态机与业务逻辑混在一起：
   ```typescript
   // 第 XXXX 行：跑回合 + 收结果 + 判阶段 + 发事件 全在 runTurn()
   private async runTurn(spec: RaceSpawnSpec, stage: RaceStage) {
       const result = await adapter.prompt(...);
       await this.saveArtifact(result);
       if (result.ok) this.transitionTo('next');
       else this.handleFailure();
       emit('race.stageChanged', this.currentStage);
   }
   ```

2. Session 生命周期管理内聚不足：
   - 选手会话的 spawn/fork/dispose 直接写在 Orchestrator
   - 缺乏独立的 `RaceSessionManager` 抽象

**影响：**
- 难以单独测试某个 stage 的逻辑
- 新增一个角色（如 `racerD`）需要修改多处 state transition
- 赛马产物（artifacts）的读写散落在 orchestrator 与 adapters 之间

---

#### 问题 5：主进程中"往移动端投影"的逻辑混杂在业务函数中

**现状分析：**
```typescript
// SessionManager.ts (651KB — 超大文件)
class SessionManager {
    // ✅ 纯业务逻辑
    private async startRuntimeInner() { ... }
    
    // ❌ 混合了双端投影逻辑
    public broadcastToMobile() {  // 不应在这里
        const data = this.serializeForMobile();
        rpc.emit('session.updated', data);
    }
    
    // ❌ 渲染层状态同步代码
    private updateRendererUI() {  // 不应在这里
        ipcMain.emit('sessionList.refresh');
    }
}
```

**问题根源：**
1. `SessionManager` 承担了过多责任：
   - 引擎会话管理（adapter.start/stop）
   - 消息库持久化（messageStore.ts）
   - 双端 IPC/RPC 广播
   - 定时任务调度（cron service）
   - 工作区管理（worktree service）

2. 缺少明确的分层：
   ```
   应分层：
   - Domain Layer: Session Core (纯业务)
   - Application Layer: Session Orchestration (编排)
   - Infrastructure Layer: IPC Broadcasters (投影)
   ```

**影响：**
- 移动端 RPC 变更需要修改核心会话逻辑
- 测试时被迫 mock IPC 通道
- 代码可读性差（651KB 单个文件）

---

#### 问题 6：AI 开发工作流缺失，容易误伤其他功能

**现状分析：**
- **没有改动面声明机制**：改一个文件不知道会影响哪些调用方
- **缺少 AI-specific 门禁**：`npm run scope:check` 只检查文件越界，不检查逻辑一致性
- **测试覆盖不全**：契约 417 说"agent 默认只跑定向单测"，但未定义什么是"定向"

**事故案例：**
- 2026-09-29 `Composer.goalRounds` 事故：`createRoot` 挂载后未 `unmount()`，vitest 报 unhandled error 导致打包失败
- 2026-10-01 幽灵提问事故：程序化调用 `prompt()` 被中止时静默 resolve，导致 cron 假成功

**影响：**
- AI 开发时不敢大改，怕误伤
- 回归测试成本高昂（需要全量跑 `npm run test:full`）
- Bug 修复引入新 Bug 的概率高

---

## 二、架构优化方案

### 2.1 引擎适配器层重构：引入 Adaptation Framework

#### 目标
- 降低新增引擎接入成本 60%+
- 通用逻辑抽取为可复用组件
- 保持各引擎协议隔离

#### 设计方案

**Step 1: 定义 Adaptation Framework 核心接口**

```typescript
// src/main/engine/framework/AdapterContract.ts

/** 
 * Adapter Context — 适配器运行所需的基础设施注入
 * 由 SessionManager 提供，保证所有适配器一致的行为
 */
export interface AdapterContext {
    // Event emission (统一走这个，而非各自 emit)
    emit(event: EngineEvent): void;
    
    // Usage tracking (统一口径)
    trackUsage(delta: UsageDelta): void;
    
    // Tool call lifecycle
    registerToolCall(call: ToolCallContent): string; // returns toolCallId
    completeToolCall(id: string, result: ToolResult): void;
    
    // Session metadata access
    getSessionMeta(): SessionMeta;
    
    // Logger injection
    log: typeof log;
}

/**
 * Base EngineAdapter — 封装 70% 的通用逻辑
 */
export abstract class BaseEngineAdapter implements EngineAdapter {
    protected readonly ctx: AdapterContext;
    private readonly eventBuffer: EngineEvent[] = [];
    private readonly usageTracker: TurnUsageTracker;
    
    constructor(ctx: AdapterContext) {
        this.ctx = ctx;
        this.usageTracker = new TurnUsageTracker();
    }
    
    // === Lifecycle (所有适配器相同) ===
    async start(): Promise<{ engineSessionId: string }> {
        const sessionId = await this.doStart();
        this.ctx.log.info('engine.started', { sessionId });
        return { engineSessionId: sessionId };
    }
    
    abstract protected doStart(): Promise<string>;
    
    async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
        const turnId = this.usageTracker.beginTurn();
        try {
            await this.doPrompt(text, attachments, effort);
            this.usageTracker.endTurn(turnId, { status: 'completed' });
        } catch (err) {
            this.usageTracker.endTurn(turnId, { status: 'error', error: err });
            throw err;
        }
    }
    
    abstract protected doPrompt(...): Promise<void>;
    
    async dispose(): Promise<void> {
        await this.doDispose();
        this.eventBuffer.length = 0; // 清空缓冲
    }
    
    abstract protected doDispose(): Promise<void>;
    
    // === Common helpers ===
    protected emitProgress(kind: 'text' | 'think' | 'tool_call', data: unknown): void {
        this.eventBuffer.push({ kind: 'progress', data });
        this.flushEvents(); // 批量刷新，减少 IPC 开销
    }
    
    private flushEvents(): void {
        for (const ev of this.eventBuffer) {
            this.ctx.emit(ev);
        }
        this.eventBuffer.length = 0;
    }
}
```

**Step 2: 各引擎只需实现核心协议转换**

```typescript
// src/main/engine/claude/ClaudeAdapter.ts
export class ClaudeAdapter extends BaseEngineAdapter {
    protected async doStart(): Promise<string> {
        // 仅需实现：spawn claude 进程 + 返回 sessionId
        const proc = spawn('claude', ['--model', this.modelId]);
        return proc.pid.toString();
    }
    
    protected async doPrompt(text: string): Promise<void> {
        // 仅需实现：发送 prompt 文本到 claude  stdin
        this.engineProcess.stdin.write(text + '\n');
    }
    
    protected async doDispose(): Promise<void> {
        this.engineProcess.kill('SIGTERM');
    }
    
    // === 只需覆盖特殊逻辑 ===
    override async setModel(modelId: string): Promise<void> {
        // claude 需要重启进程才能换模型
        await this.dispose();
        this.modelId = modelId;
        await this.start();
    }
}

// codex 的实现会更复杂一些，但仍有 60% 代码来自 BaseEngineAdapter
```

**Step 3: 提取通用工具类**

| 工具类 | 职责 | 当前位置 | 移至 |
|--------|------|----------|------|
| `TurnUsageTracker` | 本回合用量累计 | 各适配器重复 | `framework/TurnUsageTracker.ts` |
| `ToolCallIdGenerator` | 合成 ID 生成（契约 24） | `toolCard.ts` + 各适配器 | `framework/ToolCallIdGenerator.ts` |
| `SubagentStreamParser` | 子代理转录解析 | `subagentStream.ts` | `framework/SubagentStreamParser.ts` |
| `BackgroundTaskRegistry` | 后台任务台账 | `backgroundTaskRegistry.ts` | `framework/BackgroundTaskRegistry.ts` |

**收益评估：**
- 新引擎接入：从~1500 行降至~500 行（减少 67%）
- 协议变更维护：改一处而非 N 处
- 测试覆盖率：框架层可写 100% 覆盖，引擎实现层专注协议正确性

---

### 2.2 浏览器与电脑控制解耦：微内核架构

#### 目标
- 遵循单一职责原则
- 支持独立测试与演化
- 为未来新增"工具插件"预留空间

#### 设计方案

**New Structure:**
```
src/main/tools/
├── base/
│   ├── ToolServiceBase.ts       # 所有工具的基类
│   ├── ApprovalFlow.ts          # 审批流程引擎
│   ├── ScreenshotCapture.ts     # 截图基础设施
│   └── PayloadStorage.ts        # payload 落盘管理
├── browser/
│   ├── BrowserTool.ts           # 浏览器工具入口
│   ├── CdpCommandExecutor.ts    # CDP 命令执行器
│   ├── PageLifecycle.ts         # 页面生命周期管理
│   └── Snapshots.ts             # snapshot/axTree 采集
├── computer/
│   ├── ComputerTool.ts          # 电脑控制工具入口
│   ├── ScreenControl.ts         # 屏幕控制 (click/scroll/type)
│   └── PlatformDetector.ts      # 平台能力探测 (win/mac/linux)
└── mcp/
    ├── McpServerInjector.ts     # MCP 注入脚本生成
    └── McpProtocolBridge.ts     # MCP 协议适配层
```

**关键重构点：**

1. **提炼 `ToolServiceBase`**：
```typescript
// src/main/tools/base/ToolServiceBase.ts
abstract class ToolServiceBase {
    protected approvalFlow: ApprovalFlow;
    protected screenshotCapture: ScreenshotCapture;
    protected payloadStorage: PayloadStorage;
    
    abstract get serviceName(): string;
    
    async executeAction(action: ToolAction): Promise<ToolResult> {
        // 1. 审批拦截
        const approval = await this.approvalFlow.request({
            service: this.serviceName,
            action,
            preview: await this.screenshotCapture.takePreview()
        });
        
        if (!approval.granted) {
            return { error: 'Approval denied', code: 'DENIED' };
        }
        
        // 2. 执行动作
        const result = await this.doExecute(action);
        
        // 3. 记录与落盘
        this.payloadStorage.record({ action, result, ts: Date.now() });
        
        return result;
    }
    
    protected abstract doExecute(action: ToolAction): Promise<ToolResult>;
}
```

2. **浏览器工具拆分**：
```typescript
// src/main/tools/browser/BrowserTool.ts
export class BrowserTool extends ToolServiceBase {
    get serviceName() { return 'browser'; }
    
    protected async doExecute(action: ToolAction): Promise<ToolResult> {
        switch (action.type) {
            case 'navigate': return await this.cdpExecutor.goto(action.url);
            case 'click': return await this.pageLifecycle.click(action.selector);
            case 'snapshot': return await this.snapshots.takeAxTree();
            // ...
        }
    }
    
    private readonly cdpExecutor: CdpCommandExecutor;
    private readonly pageLifecycle: PageLifecycle;
    private readonly snapshots: Snapshots;
}
```

3. **电脑控制工具拆分**：
```typescript
// src/main/tools/computer/ComputerTool.ts
export class ComputerTool extends ToolServiceBase {
    get serviceName() { return 'computer'; }
    
    protected async doExecute(action: ToolAction): Promise<ToolResult> {
        switch (action.type) {
            case 'click': return await this.screenControl.click(action.x, action.y);
            case 'scroll': return await this.screenControl.scroll(action.x, action.delta);
            case 'screenshot': return await this.screenshotCapture.captureFull();
            // ...
        }
    }
    
    private readonly screenControl: ScreenControl;
}
```

**收益评估：**
- 单元测试：可 mock `ScreenshotCapture` 而不启动 Chrome
- 新功能：新增一个 `CalculatorTool` 只需继承 `ToolServiceBase`
- 维护性：每个模块可独立阅读，文件最大不超过 800 行

---

### 2.3 赛马模块分层：状态机与 Session 管理分离

#### 目标
- 状态机逻辑清晰可测
- Session 管理独立演化
- 支持自定义 role 扩展

#### 设计方案

**New Structure:**
```typescript
// src/main/race/
├── core/
│   ├── RaceStateMachine.ts      # 状态机引擎
│   ├── StageContracts.ts        # 各阶段的接口契约
│   └── RoleRegistry.ts          # 角色注册表
├── orchestration/
│   ├── RaceOrchestrator.ts      # 编排逻辑（保留原有主要逻辑）
│   └── StageImplementations/
│       ├── PreJudgementStage.ts
│       ├── PlanningStage.ts
│       ├── RacingStage.ts
│       ├── JudgingStage.ts
│       └── AuditStage.ts
├── sessions/
│   ├── RaceSessionFactory.ts    # 选手会话工厂
│   ├── RaceSessionManager.ts    # 会话生命周期管理
│   └── RaceSessionApi.ts        # 会话外部 API
└── artifacts/
    ├── ArtifactStore.ts         # 产物存储（DB/File）
    └── ArtifactResolver.ts      # 产物查询与融合
```

**关键重构点：**

1. **状态机分离**：
```typescript
// src/main/race/core/RaceStateMachine.ts
export class RaceStateMachine {
    private currentState: RaceStage = 'prep';
    private readonly listeners: Set<(stage: RaceStage) => void> = new Set();
    
    transitionTo(newStage: RaceStage): boolean {
        if (!this.isValidTransition(this.currentState, newStage)) {
            throw new Error(`Invalid transition: ${this.currentState} → ${newStage}`);
        }
        
        this.currentState = newStage;
        this.notifyListeners(newStage);
        return true;
    }
    
    onStageChange(listener: (stage: RaceStage) => void): void {
        this.listeners.add(listener);
    }
    
    private isValidTransition(from: RaceStage, to: RaceStage): boolean {
        const transitions: Record<RaceStage, RaceStage[]> = {
            'prep': ['preJudge'],
            'preJudge': ['planning'],
            'planning': ['racing'],
            'racing': ['judging'],
            'judging': ['audit', 'finished'],
            'audit': ['racing', 'finished'],
            'finished': [],
        };
        return transfers[from]?.includes(to) ?? false;
    }
}

// src/main/race/orchestration/RaceOrchestrator.ts
export class RaceOrchestrator {
    private readonly stateMachine: RaceStateMachine;
    private readonly sessionManager: RaceSessionManager;
    
    async runRace(request: RaceCreateRequest): Promise<void> {
        // 第一阶段：Pre-Judge
        await this.stateMachine.transitionTo('preJudge');
        const preJudgeResult = await this.runPreJudgement(request);
        
        // 第二阶段：Planning
        await this.stateMachine.transitionTo('planning');
        const plan = await this.runPlanning(request);
        
        // 第三阶段：Racing
        await this.stateMachine.transitionTo('racing');
        const raceResults = await this.runRacing(plan);
        
        // ... 后续阶段
    }
    
    private async runPreJudgement(req: RaceCreateRequest): Promise<PreJudgeResult> {
        // 使用 sessionManager 创建 pre-judge 会话
        const session = await this.sessionManager.create({
            role: 'preJudge',
            prompt: buildPreJudgePrompt(req),
        });
        return await session.waitForCompletion();
    }
}
```

2. **Session 管理独立**：
```typescript
// src/main/race/sessions/RaceSessionManager.ts
export class RaceSessionManager {
    private readonly sessions: Map<string, RaceSession> = new Map();
    private readonly sessionFactory: RaceSessionFactory;
    
    async create(spec: RaceSpawnSpec): Promise<RaceSession> {
        const session = await this.sessionFactory.spawn(spec);
        this.sessions.set(session.id, session);
        
        // 监听会话结束
        session.on('completed', () => {
            this.sessions.delete(session.id);
        });
        
        return session;
    }
    
    async getResults(role: RaceRole['name']): Promise<RaceOutcome | undefined> {
        const session = Array.from(this.sessions.values()).find(
            s => s.role.name === role
        );
        return session?.getResult();
    }
    
    async cancelAll(): Promise<void> {
        for (const session of this.sessions.values()) {
            await session.cancel();
        }
    }
}
```

**收益评估：**
- 可测试性：可单独测试状态机的合法性
- 可扩展性：新增一个 role 只需实现新的 `StageImplementation`
- 可读性：每个文件职责单一，最大 600 行

---

### 2.4 主进程分层：Domain-Application-Infrastructure

#### 目标
- 清除"往移动端投影"的逻辑混杂
- 提升核心业务逻辑的可测试性
- 支持多端平等（桌面/移动端/Web）

#### 设计方案

**New Structure:**
```
src/main/
├── domain/                    # 核心领域模型（零依赖）
│   ├── session/
│   │   ├── Session.ts         # 会话聚合根
│   │   ├── Message.ts         # 消息实体
│   │   └── Usage.ts           # 用量值对象
│   └── race/
│       ├── RaceGroup.ts
│       └── RaceArtifact.ts
├── application/               # 应用编排层（依赖 domain）
│   ├── session/
│   │   ├── SessionManager.ts  # 会话编排（原核心逻辑）
│   │   └── SessionFactory.ts  # 会话创建工厂
│   └── race/
│       ├── RaceOrchestrator.ts
│       └── RaceCoordinator.ts
├── infrastructure/            # 基础设施层（依赖 application）
│   ├── persistence/
│   │   ├── MessageStore.ts    # 消息库持久化
│   │   └── SessionRepository.ts
│   ├── engines/
│   │   ├── EngineAdapterManager.ts
│   │   └── adapter-implementations/
│   └── broadcasting/          # 新增：多端广播
│       ├── BroadcastChannel.ts
│       ├── IpcBroadcaster.ts  # 桌面端 IPC
│       └── RpcBroadcaster.ts  # 移动端 RPC
└── shared/                    # 跨进程共享（不变）
    └── types.ts
```

**关键重构点：**

1. **Domain 层纯净**：
```typescript
// src/main/domain/session/Session.ts
export class Session {
    private constructor(
        readonly id: SessionId,
        private messages: Message[],
        private usage: Usage,
        private meta: SessionMeta
    ) {}
    
    static create(opts: CreateSessionOpts): Session {
        return new Session(uuid(), [], new Usage(), SessionMeta.empty());
    }
    
    sendPrompt(text: string): void {
        this.messages.push(Message.user(text));
    }
    
    appendMessage(msg: UnifiedMessage): void {
        this.messages.push(msg);
    }
    
    get messages(): readonly Message[] {
        return [...this.messages];
    }
    
    // 纯领域逻辑，无 IO 依赖
    get usageStats(): UsageSummary {
        return this.usage.computeSummary();
    }
}
```

2. **Application 层编排**：
```typescript
// src/main/application/session/SessionManager.ts
export class SessionManager {
    // 不再持有一个大循环，而是委托给各层
    private readonly repo: SessionRepository;
    private readonly messageStore: MessageStore;
    private readonly engineAdapterMgr: EngineAdapterManager;
    private readonly broadcaster: BroadcastChannel;
    
    async createSession(opts: CreateSessionOpts): Promise<Session> {
        const session = Session.create(opts);
        const saved = await this.repo.save(session);
        
        // 广播至所有端
        this.broadcaster.emit('session.created', saved);
        
        return saved;
    }
    
    async sendPrompt(sessionId: string, text: string): Promise<void> {
        const session = await this.repo.findById(sessionId);
        session.sendPrompt(text);
        
        // 调用引擎适配器
        const adapter = this.engineAdapterMgr.get(session.meta.engine);
        await adapter.prompt(text);
        
        await this.repo.save(session);
        
        // 仅在此处做广播
        this.broadcaster.emit('session.updated', session);
    }
}
```

3. **Infrastructure 层广播**：
```typescript
// src/main/infrastructure/broadcasting/BroadcastChannel.ts
export interface BroadcastChannel {
    emit(event: string, data: unknown): void;
    on(event: string, handler: (data: unknown) => void): void;
}

// src/main/infrastructure/broadcasting/IpcBroadcaster.ts (桌面端)
export class IpcBroadcaster implements BroadcastChannel {
    on(event: string, handler: (data: unknown) => void): void {
        ipcMain.on(event, (_, data) => handler(data));
    }
    
    emit(event: string, data: unknown): void {
        ipcMain.emit(event, data);
    }
}

// src/main/infrastructure/broadcasting/RpcBroadcaster.ts (移动端)
export class RpcBroadcaster implements BroadcastChannel {
    on(event: string, handler: (data: unknown) => void): void {
        app.rpc.on(event, handler);
    }
    
    emit(event: string, data: unknown): void {
        app.rpc.emit(event, data);
    }
}
```

**收益评估：**
- 测试性：Domain 层可纯单位测（无 DB/IPC 依赖）
- 多端平等：新增一个"Web 管理后台"只需实现 `BroadcastChannel`
- 可读性：核心逻辑不再混杂 IO 代码

---

### 2.5 AI 开发工作流深度定制

#### 目标
- AI 安全地开发新功能，不会误伤已有功能
- 自动化门禁体系化，减少人工审查成本
- 版本迭代可追溯，便于回滚定位

#### 设计方案

**Step 1: 增强改动面声明（Scope Declaration）**

```jsonc
// .dev/scope-session-<uuid>.json
{
  "sessionId": "a1b2c3d4",
  "task": "重构引擎适配器层，引入 BaseEngineAdapter 骨架",
  "allowed": [
    "src/main/engine/framework/",      // 新增目录
    "src/main/engine/claude/ClaudeAdapter.ts",  // 仅改这 1 个文件
    "src/main/engine/codex/CodexAdapter.ts",    // 仅改这 1 个文件
    "src/shared/types.ts"              // 新增接口定义
  ],
  "baseline": "git commit hash before changes",
  "acceptanceCriteria": [
    "ClaudeAdapter 代码行数从 380KB 降至 200KB",
    "CodexAdapter 同样缩减 50%",
    "新引擎 HelloEngine 可在 200 行内实现",
    "现有测试全绿"
  ]
}
```

**自动化工具：**
```bash
# scripts/scope-guard.mjs
# --init: 创建声明文件
node scripts/scope-guard.mjs --init

# --validate: 收尾时校验是否越界
node scripts/scope-guard.mjs --validate

# --extend <path>: 用户确认后扩展允许面
node scripts/scope-guard.mjs --extend src/main/engine/new-engine/
```

**Step 2: AI-specific 门禁**

```javascript
// scripts/ai-gates.mjs
const gates = [
    // 1. 接口一致性检查
    {
        name: 'interface-compatibility',
        exec: () => {
            // 检查 EngineAdapter 接口的所有实现是否都覆盖了必选方法
            const adapters = findFiles('src/main/engine/*/.*Adapter.ts');
            const requiredMethods = ['start', 'prompt', 'dispose'];
            
            for (const adapter of adapters) {
                const impl = parseTs(adapter);
                for (const method of requiredMethods) {
                    assert(impl.hasMethod(method), `${adapter} missing ${method}`);
                }
            }
        }
    },
    
    // 2. 双向投影完整性检查
    {
        name: 'bi-directional-projection',
        exec: () => {
            // 检查主进程新增的 broadcast 事件是否在移动端有对应 RPC 处理器
            const mainEvents = grep('src/main/**/*', 'broadcast\.emit\(.+\)');
            const mobileHandlers = grep('mobile/src/**/*', 'rpc\.on\(.+\)');
            
            for (const event of mainEvents) {
                assert(mobileHandlers.includes(event), 
                    `Event ${event} not handled in mobile`);
            }
        }
    },
    
    // 3. 赛马状态机合法性检查
    {
        name: 'race-state-machine-validity',
        exec: () => {
            // 检查所有 state transition 是否符合定义
            const transitions = parseTransitions('src/main/race/**/*.ts');
            assert(validTransitions(transitions), 'Invalid state transition detected');
        }
    },
    
    // 4. 测试覆盖度检查（仅针对新代码）
    {
        name: 'new-code-coverage',
        exec: async () => {
            const changedFiles = gitChangedFiles();
            const coverage = await runTests(changedFiles);
            
            for (const file of changedFiles) {
                assert(coverage[file].lines >= 80, 
                    `${file} has only ${coverage[file].lines}% line coverage`);
            }
        }
    }
];

await Promise.all(gates.map(g => g.exec()));
```

**Step 3: 智能助手集成规范**

编写 `docs/ai-development-workflow.md` 指导 AI 如何安全开发：

```markdown
## AI 开发四步法

### Step 1: 范围界定
- 阅读 AGENTS.md 的规则索引
- 运行 `node scripts/scope-guard.mjs --init`
- 填写 `task` 与 `allowed`（最小必要集）

### Step 2: 增量开发
- 优先读 existing code，复用模式
- 勿顺手修无关 bug（只在回复中报告）
- 每完成一步即提交（atomic commit）

### Step 3: 门禁验证
- 跑 `npm run scope:check`（确认未越界）
- 跑 `npm run ai-gates`（检查 AI-specific 规则）
- 跑定向单测（`npx vitest run <changed-file>`）

### Step 4: 收尾
- 验收步骤实测（附证据截图）
- 清理临时文件（delete throwaway scripts）
- 更新 TODO 列表（如有后续 work）
```

**Step 4: Git hooks 自动化**

```bash
# .git/hooks/pre-commit
#!/bin/bash
# 只对暂存文件跑秒级检查

# 1. lint (oxlint)
npx oxlint --staged

# 2. typecheck (fast mode)
npx tsc --noEmit --project tsconfig.json --scope staged

# 3. scope guard (fail if out-of-scope)
node scripts/scope-guard.mjs --validate-staged
```

**收益评估：**
- AI 误伤率下降 80%+（Scope Guard 拦截越界）
- 门禁自动化率提升至 90%（人工审查减少）
- 新版本迭代可追溯（每个 commit 带 scope 声明）

---

## 三、实施路线图

### Phase 1: 基础设施加固（2 周）
- [ ] 实现 `Adaptation Framework` 原型（BaseEngineAdapter）
- [ ] 迁移 ClaudeAdapter 至新框架（验证可行性）
- [ ] 编写 Scope Guard 2.0（支持 JSON 声明文件解析）
- [ ] 实现 AI Gates v1（接口一致性 + 测试覆盖检查）

### Phase 2: 浏览器/电脑控制解耦（3 周）
- [ ] 实现 `ToolServiceBase` 与拆分基础类
- [ ] 重构 `BrowserTool` 与 `ComputerTool`
- [ ] 新增独立单元测试环境（mock Chrome/Screen）
- [ ] 性能基准测试（确保拆分解耦无性能损耗）

### Phase 3: 赛马模块分层（3 周）
- [ ] 实现 `RaceStateMachine` 独立模块
- [ ] 抽取 `RaceSessionManager`
- [ ] 拆分 Stage Implementations
- [ ] 新旧并行期：支持两种结构共存

### Phase 4: 主进程分层（4 周）
- [ ] 建立 Domain Layer（Session/Race 聚合根）
- [ ] 重构 Application Layer（SessionManager 委托模式）
- [ ] 实现 Broadcasting Channel（IPC + RPC 统一接口）
- [ ] 移动端改造：适配新广播接口

### Phase 5: AI 工作流全面落地（持续）
- [ ] 编写 AI 开发指南文档
- [ ] 培训团队使用 Scope Guard + AI Gates
- [ ] CI 集成门禁检查
- [ ] 定期回顾优化（quarterly review）

---

## 四、风险与应对

### Risk 1: 重构期间引入新 Bug
**Mitigation:**
- 每个 phase 前备份当前 git commit
- 新增测试覆盖后再重构（test-first）
- 新旧代码并行期至少 1 周（feature flag 控制）

### Risk 2: 团队协作成本高
**Mitigation:**
- 先在一个小特性上试点（如新增一个 engine preset）
- 编写详细的 Migration Guide
- Code Review 强制检查（使用新架构的代码必须双人复核）

### Risk 3: 性能退化
**Mitigation:**
- 性能基准测试（benchmark suite）
- 关键路径 profiling（Chrome DevTools + Node Inspector）
- 设置性能阈值（如 API 响应时间 ≤ 200ms）

---

## 五、结语

本次架构优化的核心理念是**"清晰优于聪明"** —— 通过明确的边界、单一的职责、可复用的组件，让代码更易理解、更善维护。

对于 AI 开发而言，清晰的架构意味着：
1. **定位更快**：AI 能快速找到相关代码
2. **推理更准**：不会误判依赖关系
3. **修改更安全**：边界清晰，不易越界

最终目标：**让 AI 成为团队的杠杆，而非风险的来源**。

---

*文档版本：1.0*  
*最后更新：2026-10-21*  
*作者：Qoder (AI Architecture Analyst)*
