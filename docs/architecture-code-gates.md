# CyberSlots 架构代码卡点设计指南

> **用途**: 为 AI 开发者提供**代码级正确性检查标准**。每个关键位置都包含：
> - ❌ **错误示例**（常见陷阱）
> - ✅ **正确实现**（符合架构模式）
> - 🔍 **检查项**（静态/动态验证清单）

---

## Phase 1: EngineAdapterBase - 核心模式卡点

### 🚧 卡点 1.1: `spawnInner()` 的实现纪律

#### ❌ 错误示例：直接操作进程未做状态隔离

```typescript
// ❌ WRONG: 忘记检查 childProcess 是否已存在，可能导致重复 spawn
protected async spawnInner(): Promise<string> {
  const cliPath = await resolveCli();
  this.childProcess = spawn(cliPath, ['--cwd', this.cwd]); // ❌ 无 guard
  
  // 未等待引擎就绪就立即返回
  return 'dummy-id'; 
}
```

**问题诊断:**
- 调用方 `start()` 已有 guard，但子类不应假设“一定能启动成功”
- 若后续 `initEventLoop()` 失败，`childProcess` 残留导致资源泄露
- 返回的 engineSessionId 是硬编码的，无法用于 resume

---

#### ✅ 正确实现：保证原子性和可恢复性

```typescript
// ✅ CORRECT: 遵循“三阶段提交”模式
protected async spawnInner(): Promise<string> {
  // 阶段 1: 校验外部条件（CLI 是否存在）
  try {
    require.resolve('dsh-cli');
  } catch (err) {
    throw new Error('DSH CLI not found. Install with: npm install -g dsh-cli');
  }
  
  // 阶段 2: spawn 子进程（绑定到实例字段前确保能 clean up）
  const cliPath = await resolveDshCli();
  const args = ['--mode', 'rpc-ui', '--cwd', this.cwd];
  
  const tempChild = spawn(cliPath, args); // ⚠️ 先用临时变量
  
  const cleanup = () => {
    if (tempChild && !tempChild.killed) {
      tempChild.kill('SIGTERM');
    }
  };
  
  try {
    // 阶段 3: 等待引擎就绪信号（只有确认成功后才绑定实例字段）
    const sessionId = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Spawn timeout')), 30000);
      
      // 监听启动信号（必须匹配引擎实际 protocol）
      const checkReady = (event: EngineEvent) => {
        if (event.type === 'system.init') {
          clearTimeout(timeout);
          resolve(event.sessionId);
        }
      };
      
      this.on('system.init', checkReady);
    });
    
    // ✅ 只在这里绑定实例字段（atomic assignment）
    this.childProcess = tempChild;
    
    return sessionId;
    
  } catch (err) {
    cleanup(); // 确保失败时释放资源
    throw err;
  }
}
```

**🔍 检查项：**
- [ ] 是否有超时保护 (`setTimeout` + `reject`)？
- [ ] 是否在确认成功后才赋值 `this.childProcess`？
- [ ] 失败路径是否有 `cleanup()` 钩子？
- [ ] 返回的 ID 是否来自引擎的真实响应而非硬编码？

---

### 🚧 卡点 1.2: `parseEvent()` 的事件映射模式

#### ❌ 错误示例：JSON 解析失败抛错阻塞流程

```typescript
// ❌ WRONG: 解析失败导致整个事件循环崩溃
protected parseEvent(line: string): EngineEvent | null {
  const msg = JSON.parse(line); // ❌ 可能抛错
  
  switch (msg.type) {
    case 'turn/started':
      return { type: 'turn.started', ...msg };
    default:
      return null;
  }
}
```

**问题诊断:**
- 某些引擎协议会发送多行碎片帧（如长文本 delta 被 split）
- JSON 解析失败应立即 discard，而不是 propagate error
- 缺少对未知类型的 gracefully handling

---

#### ✅ 正确实现：增量缓冲 + 容错解析

```typescript
// ✅ CORRECT: 遵循“缓冲器模式”
private buffer = '';

protected override parseEvent(line: string): EngineEvent | null {
  this.buffer += line; // 追加到缓冲
  
  let newlineIdx;
  while ((newlineIdx = this.buffer.indexOf('\n')) >= 0) {
    const frame = this.buffer.slice(0, newlineIdx); // 提取完整帧
    this.buffer = this.buffer.slice(newlineIdx + 1); // 剩余内容留在 buffer
    
    if (!frame.trim()) continue; // 空行跳过
    
    try {
      const msg = JSON.parse(frame);
      return this.convertToEngineEvent(msg); // 委托给具体转换逻辑
      
    } catch (err) {
      // JSON 解析失败 → 可能是跨帧碎片，继续累积
      log.debug('engine.parse', `Partial frame, waiting for more: ${frame.slice(0, 50)}...`);
      return null;
    }
  }
  
  // 没有完整的帧可解析
  return null;
}

/**
 * 将引擎原生消息转换为 EngineEvent
 * 单一真源：所有 event 类型映射都在此统一处理
 */
private convertToEngineEvent(msg: Json): EngineEvent {
  switch (msg.type) {
    case 'turn/started':
      return {
        type: 'turn.started',
        turnId: msg.turnId,
        modelId: msg.modelId
      };
    
    case 'text/delta':
      return {
        type: 'message.delta',
        messageId: msg.messageId,
        text: msg.delta
      };
    
    case 'tool/upsert':
      return {
        type: 'tool.upsert',
        toolCallId: msg.id,
        content: this.buildToolContent(msg)
      };
    
    case 'result':
      // 终态：回合结束
      return {
        type: 'turn.ended',
        usage: this.buildUsageInfo(msg),
        isError: msg.isError ?? false
      };
    
    default:
      // 未知类型静默丢弃（不阻塞主流程）
      return null;
  }
}
```

**🔍 检查项：**
- [ ] 是否有 `buffer` 成员变量处理多行帧？
- [ ] JSON 解析失败是否 `return null` 而非 `throw`？
- [ ] 是否分离了 `parseEvent()`（缓冲逻辑）和 `convertToEngineEvent()`（语义映射）？
- [ ] 未知事件类型是否静默处理（`return null`）？

---

### 🚧 卡点 1.3: `dispose()` 的资源回收模式

#### ❌ 错误示例：未清理订阅者导致内存泄漏

```typescript
// ❌ WRONG: dispose 后仍有事件回调被引用
async dispose(): Promise<void> {
  this.childProcess?.kill('SIGTERM'); // ❌ 只杀进程
  // ❌ 忘记清除 eventHandlers Map
}
```

**问题诊断:**
- `eventHandlers` 持有大量闭包引用 → 阻止 GC
- AbortController 未触发 → 异步操作悬而未决
- 多次调用 dispose 可能抛错（非幂等）

---

#### ✅ 正确实现：多级回收 + 幂等保护

```typescript
// ✅ CORRECT: 遵循“三道防线”回收策略
private disposeController = new AbortController();
private eventHandlers = new Map<string, EngineEventSink[]>();

async dispose(): Promise<void> {
  // 第一道：标记已废弃（stop accepting new events）
  if (!this.childProcess) {
    return; // 幂等：未启动直接返回
  }
  
  this.disposeController.abort(); // 触发所有监听 abort 的异步操作
  
  // 第二道：清理事件订阅（防止内存泄漏）
  const handlers = Array.from(this.eventHandlers.values()).flat();
  for (const handler of handlers) {
    // 清空外部引用（让 GC 有机会回收 closure）
    Object.setPrototypeOf(handler, null); 
  }
  this.eventHandlers.clear();
  
  // 第三道：等待进程退出（带超时保护）
  const exitPromise = awaitEngineTreeExit(this.childProcess.pid);
  const timeoutPromise = sleep(5000).then(() => 
    Promise.reject(new Error('Dispose timeout'))
  );
  
  try {
    await Promise.race([exitPromise, timeoutPromise]);
    log.info('engine.dispose', 'Clean exit');
  } catch {
    // 超时强制 kill
    killEngineTree(this.childProcess.pid);
    log.warn('engine.dispose', 'Forced termination');
  } finally {
    // 收尾：清空内部状态
    this.childProcess = undefined;
  }
}
```

**🔍 检查项：**
- [ ] 是否先 `abort()` 再清理？
- [ ] 是否清空 `eventHandlers` Map？
- [ ] 是否设置 `childProcess = undefined` 防止误用？
- [ ] 多次调用 `dispose()` 是否不会抛错（幂等）？

---

### 🚧 卡点 1.4: 日志敏感信息过滤

#### ❌ 错误示例：直接记录完整 payload

```typescript
// ❌ WRONG: 暴露凭据和会话 ID
log.error('engine.spawn', `Failed: ${JSON.stringify(msg)}`, err);
```

**问题诊断:**
- `msg` 可能包含 API key / session token / user data
- JSON 序列化可能暴露内部结构细节

---

#### ✅ 正确实现：摘要化日志字段

```typescript
// ✅ CORRECT: 仅记录必要元数据
log.error('engine.spawn', 
  `Session ${this.sessionId} failed to start in ${this.cwd}`,
  {
    sessionId: this.sessionId.substring(0, 8), // 脱敏
    cwd: basename(this.cwd), // 仅相对路径
    errorType: err.constructor.name
  },
  err // 单独传 Error 对象，logger 会自动脱敏 stack
);
```

**🔍 检查项:**
- [ ] 日志中是否出现完整 session ID？→ 应截断前 8 位
- [ ] 是否记录绝对路径？→ 应用 basename()
- [ ] 是否包含任何凭据字段（token/apiKey/password）？→ 必须删除
- [ ] Error 对象是否单独传入（而非 stringify）？→ 允许 logger 处理 stack trace

---

## Phase 2: 双端复用加固

### 🚧 卡点 2.1: shared 层依赖注入模式

#### ❌ 错误示例：直接在 shared 中 import electron

```typescript
// ❌ WRONG: shared 层混入平台特定依赖
import { app } from 'electron'; // ❌ 编译期报错或运行时破坏

export function getPlatformData() {
  return app.getPath('userData'); // ❌ 移动端无此 API
}
```

---

#### ✅ 正确实现：抽象接口 + 上层注入

```typescript
// ✅ CORRECT: shared 层定义纯函数接口
// src/shared/platform.ts

export interface PlatformApi {
  getUserDataPath(): string;
  getAppVersion(): string;
}

// shared 层只提供通用逻辑，不实现平台细节
export function normalizePlatformData(api: PlatformApi): string {
  return `${api.getAppVersion()}@${api.getUserDataPath()}`;
}

// ========== 桌面端实现 ==========
// src/renderer/src/platformImpl.ts

import { app } from 'electron';
import type { PlatformApi } from '@shared/platform';

export const desktopApi: PlatformApi = {
  getUserDataPath: () => app.getPath('userData'),
  getAppVersion: () => app.getVersion()
};

// ========== 移动端实现 ==========
// mobile/src/platformImpl.ts

export const mobileApi: PlatformApi = {
  getUserDataPath: () => '/data/data/com.cyberslots/cache',
  getAppVersion: () => '1.0.0'
};

```

**🔍 检查项：**
- [ ] `src/shared/*` 是否 import `electron`？→ 禁止
- [ ] 平台特定 API 是否定义为接口？→ 应抽象为 contract
- [ ] UI 层是否分别实现接口？→ 应拆分为 `*Impl.ts`

---

### 🚧 卡点 2.2: race 领域逻辑单一真源

#### ❌ 错误示例：两端各自手写 `canResumeRace`

```typescript
// ❌桌面端 src/renderer/.../RaceStatusPill.tsx
const canResume = race.interrupted && race.stage !== 'done';

// ❌移动端 mobile/src/.../MobileRaceCard.tsx  
const canResume = !race.finished && race.active; // ❌ 不同逻辑！
```

**问题诊断:**
- 两处判据不一致 → 同一场赛马两端显示相反状态
- 修复一处时需同步修改另一处 → 容易遗漏

---

#### ✅ 正确实现：共享层提供唯一真源

```typescript
// ✅ CORRECT: 在 shared/race.ts 定义判据
export function canResumeRace(g: RaceOutcomeLike): boolean {
  if (g.stage === 'done' || g.stage === 'config') return false;
  if (raceTerminalNeedsAttention(g)) return false;
  return g.interrupted === true;
}

// ========== 桌面端消费 ==========
// src/renderer/src/.../RaceStatusPill.tsx
import { canResumeRace } from '@shared/race';

const canResume = canResumeRace(raceGroup);

// ========== 移动端消费 ==========
// mobile/src/.../MobileRaceCard.tsx
import { canResumeRace } from '@shared/race';

const canResume = canResumeRace(remoteRaceGroup);
```

**🔍 检查项：**
- [ ] 是否存在两处或以上同名判据函数？→ 应合并至 shared
- [ ] 是否直接 `import @shared/race`？→ 禁止 inline 逻辑
- [ ] 判据函数参数是否为最小结构体？→ 避免传递整个 `RaceGroup`

---

## Phase 3: ToolServiceBase 重构

### 🚧 卡点 3.1: 审批门禁分级模式

#### ❌ 错误示例：hardcode 审批阈值

```typescript
// ❌ WRONG: 每个工具都写死审批逻辑
async approveBrowserAction(action: BrowserAction): Promise<boolean> {
  if (action.type === 'click') return true; // ❌ 无脑放行
  if (action.type === 'navigate') {
    return isWhitelisted(action.url); // ❌ 白名单硬编码
  }
}

async approveComputerAction(action: ComputerAction): Promise<boolean> {
  if (action.type === 'screenshot') return true; // ❌ 与浏览器共用逻辑缺失
}
```

---

#### ✅ 正确实现：基于 Policy 的分级闸口

```typescript
// ✅ CORRECT: 抽取共享审批调度器
// src/main/tools/ApprovalScheduler.ts

export type PermissionLevel = 'read' | 'navigate' | 'write' | 'danger';

interface PolicyGate {
  level: PermissionLevel;
  autoApproveModes: ('default' | 'auto' | 'yolo')[];
  whitelist?: string[];
}

const POLICY_MAP: Record<string, PolicyGate> = {
  'browser.navigate': {
    level: 'navigate',
    autoApproveModes: ['yolo'],
    whitelist: ['https://google.com', 'https://github.com']
  },
  'browser.click': {
    level: 'write',
    autoApproveModes: ['auto', 'yolo']
  },
  'computer.screenshot': {
    level: 'read',
    autoApproveModes: ['default', 'auto', 'yolo']
  },
  'computer.click': {
    level: 'danger',
    autoApproveModes: ['yolo']
  }
};

export class ApprovalScheduler {
  private pending = new Map<string, {
    resolve: (approved: boolean) => void;
    timer: NodeJS.Timeout;
  }>();
  
  async gate(
    toolName: string, 
    permissionMode: PermissionMode, 
    preview: ActionPreview
  ): Promise<ApprovedAction> {
    const policy = POLICY_MAP[toolName];
    if (!policy) throw new Error(`Unknown tool: ${toolName}`);
    
    // 自动批准档直通
    if (policy.autoApproveModes.includes(permissionMode)) {
      if (policy.whitelist && !isWhitelisted(preview.target)) {
        throw new Error('Not whitelisted');
      }
      return { approved: true, action: preview };
    }
    
    // 需要人工审批
    return new Promise((resolve) => {
      const requestId = randomUUID();
      
      // 弹出审批卡
      this.pending.set(requestId, {
        resolve,
        timer: setTimeout(() => {
          this.pending.delete(requestId);
          resolve({ approved: false, reason: 'timeout' });
        }, 120_000)
      });
      
      IPC.emit('approval.request', { requestId, preview, policy });
    });
  }
}
```

**🔍 检查项：**
- [ ] 是否将所有工具的审批规则集中到 `POLICY_MAP`？
- [ ] `autoApproveModes` 是否正确映射（default → never, yolo → always）？
- [ ] 超时逻辑是否在 `pending Map` 内管理？
- [ ] 审批请求是否走 IPC 通道而非同步弹窗？

---

### 🚧 卡点 3.2: 会话独占锁管理

#### ❌ 错误示例：无锁竞争防护

```typescript
// ❌ WRONG: 多个会话同时 write 桌面
let ownerSessionId: string | undefined;

async handleWrite(sessionId: string, action: WriteAction) {
  ownerSessionId = sessionId; // ❌ 竞态条件
  await executeAction(action);
}
```

---

#### ✅ 正确实现：TTL + 显式释放

```typescript
// ✅ CORRECT: 会话独占锁带 TTL
class ComputerService {
  private ownerSessionId: string | undefined;
  private ownerLastActionAt = 0;
  private readonly OWNER_IDLE_TTL_MS = 10 * 60 * 1000;
  
  async handleWrite(sessionId: string, action: WriteAction) {
    // 检查是否空闲过期
    if (this.ownerSessionId && 
        Date.now() - this.ownerLastActionAt > this.OWNER_IDLE_TTL_MS) {
      this.releaseOwner(); // 自动释放
    }
    
    // 抢占锁（若有人占用且未过期）
    if (this.ownerSessionId && this.ownerSessionId !== sessionId) {
      throw new Error(
        `Desktop already locked by ${this.ownerSessionId}. ` +
        `Estimated release: ${this.OWNER_IDLE_TTL_MS / 60000}min`
      );
    }
    
    this.ownerSessionId = sessionId;
    this.ownerLastActionAt = Date.now();
    
    try {
      return await executeAction(action);
    } finally {
      // ✅ 可选：回合结束时主动释放
      // this.releaseOwnerForSession(sessionId);
    }
  }
  
  private releaseOwner(): void {
    this.ownerSessionId = undefined;
    log.debug('computer.lock', 'Idle lock released');
  }
}
```

**🔍 检查项：**
- [ ] 是否有 TTL 机制防止死锁？
- [ ] 锁竞争时是否给出友好提示（含预计释放时间）？
- [ ] `finally` 块是否清理状态？
- [ ] 是否支持主动 `releaseOwnerForSession()` 提前释放？

---

## Phase 4: 赛马模块解耦

### 🚧 卡点 4.1: 审计结论解析模式

#### ❌ 错误示例：正则匹配散落在多处

```typescript
// ❌ WRONG: 各 adapter 自己写解析逻辑
function parseAuditConclusion(text: string) {
  const match = text.match(/VERDICT:\s*(PASS|FAIL)/i);
  return match ? match[1] === 'PASS' : false;
}

// 另一个文件里又写一遍...
function parseFixItems(text: string) {
  const lines = text.split('\n').filter(l => l.startsWith('- [x]'));
  // ...
}
```

---

#### ✅ 正确实现：专用 Parser 类集中处理

```typescript
// ✅ CORRECT: 独立模块封装解析逻辑
// src/main/race/RaceAuditParser.ts

export interface Issue {
  actionable: boolean;
  summary: string;
  details: string;
}

export interface AuditConclusion {
  passed: boolean;
  fixableIssues: Issue[];
  nonActionable: Issue[];
}

export class RaceAuditParser {
  private static VERDICT_RE = /VERDICT:\s*(PASS|FAIL)/i;
  private static FIX_ITEM_RE = /-\s*\[(x| )\]\s*(.+?)[:：]\s*(.+)/;
  
  parse(transcript: string): AuditConclusion {
    const verdictMatch = transcript.match(this.VERDICT_RE);
    const fixes = this.extractFixItems(transcript);
    
    return {
      passed: verdictMatch?.[1]?.toUpperCase() === 'PASS',
      fixableIssues: fixes.filter(f => f.actionable),
      nonActionable: fixes.filter(f => !f.actionable)
    };
  }
  
  private extractFixItems(text: string): Issue[] {
    const issues: Issue[] = [];
    const lines = text.split('\n');
    
    for (const line of lines) {
      const match = line.match(this.FIX_ITEM_RE);
      if (match) {
        issues.push({
          actionable: match[1] === ' ', // ✓表示待修复
          summary: match[2].trim(),
          details: match[3].trim()
        });
      }
    }
    
    return issues;
  }
}

// ========== 使用方（RaceOrchestrator）==========
export class RaceOrchestrator {
  private readonly auditParser = new RaceAuditParser();
  
  async processAuditResult(auditTranscript: string) {
    const conclusion = this.auditParser.parse(auditTranscript);
    if (conclusion.passed) {
      this.transitionTo('done');
    } else {
      this.presentFixList(conclusion.fixableIssues);
    }
  }
}
```

**🔍 检查项：**
- [ ] 正则表达式是否封装在 Parser 类内？
- [ ] 是否有单测覆盖典型/边界案例？
- [ ] 返回结构是否为 `Issue[]` 数组而非字符串？
- [ ] 是否能处理多语言分隔符（中英文冒号）？

---

## 附录：AI 指令模板（可直接复制使用）

```markdown
# 任务：迁移 OMP 适配器至 EngineAdapterBase

## 执行步骤

### Step 1: 创建新文件继承基类
- 文件：`src/main/engine/omp/OmpAdapter.new.ts`
- 从 `EngineAdapterBase` 继承
- 实现以下抽象方法：
  1. `spawnInner()` - 卡点 1.1，确保 atomic assignment
  2. `parseEvent()` - 卡点 1.2，使用 buffer 模式

### Step 2: 编写单元测试
- 文件：`src/main/engine/omp/OmpAdapter.new.test.ts`
- 覆盖场景：
  - 正常启动 → system.init 事件到达
  - prompt 派发 → 收到 turn.started/text.delta/result
  - dispose 调用 → 进程优雅退出（检查 no leak）

### Step 3: 对比验证
- 运行旧版测试：`npx vitest run src/main/engine/omp/OmpAdapter.test.ts`
- 运行新版测试：`npx vitest run src/main/engine/omp/OmpAdapter.new.test.ts`
- 两者覆盖率差异 ≤5%

### Step 4: 集成替换
- 更新 `SessionManager.buildAdapter()` 工厂函数
- 删除 `.old.ts` 备份
- Commit message 需包含 "Refactor: migrate OMP to EngineAdapterBase"

## 关键卡点检查清单

✅ spawnInner():
  - [ ] 有超时保护吗？
  - [ ] childProcess 绑定前确认引擎就绪了吗？
  - [ ] 失败路径有 cleanup() 吗？

✅ parseEvent():
  - [ ] 使用 buffer 处理多行帧吗？
  - [ ] JSON 解析失败 return null 而非 throw？
  - [ ] 未知事件静默处理吗？

✅ dispose():
  - [ ] abort() 先于清理调用吗？
  - [ ] eventHandlers Map 清空了吗？
  - [ ] childProcess = undefined 收尾了吗？

## 验收标准

- [ ] npm run typecheck 全仓通过
- [ ] 单测通过率 ≥95%
- [ ] 启动耗时增加 ≤50ms
- [ ] 日志中无敏感信息泄露
```

---

本指南应与 [`docs/architecture-implementation-playbook.md`](./architecture-implementation-playbook.md) 配合使用，作为代码级质量门禁。
