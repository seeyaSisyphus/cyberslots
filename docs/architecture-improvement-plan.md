# CyberSlots 架构优化与改进方案

## 一、现状评估

### 1.1 现有架构亮点

项目已经具备良好的架构基础:

**1.1.1 多引擎适配器模式成熟**
- `EngineAdapter` 接口定义清晰，职责单一
- 各适配器 (Claude/Codex/OMP/Kimi/Opencode/DSH) 严格遵循统一事件协议
- 共享件 (`toolCard.ts`, `subagentStream.ts`) 成功收口结构性问题

**1.1.2 双端复用机制有效**
- `src/shared/` 模块被桌面端和移动端 PWA 共同引用
- 领域模型 (如 `race.ts`) 实现跨端唯一真源
- 类型安全由 TypeScript 编译期保证

**1.1.3 工具服务层设计优秀**
- `BrowserService` / `ComputerService` 采用 Host 抽象隔离平台差异
- 审批门禁集中管理，分级授权策略清晰
- MCP 工具标准化暴露 (stdio 脚本 + loopback HTTP)

**1.1.4 赛马模块复杂但完整**
- `RaceOrchestrator` 状态机驱动明确
- `shared/race.ts` 定义完整领域模型与终局判定逻辑
- 多角色并行执行与结果融合机制完善

### 1.2 发现的关键问题

#### **问题 A: 多引擎接入成本仍偏高**

**现象:**
```
7 个适配器重复实现以下相似逻辑:
- 进程生命周期管理 (spawn/dispose/waitForExit)
- 事件流解析 (NDJSON/stream-json/RPC)
- 用量累计口径差异处理
- 子代理转录文件读取逻辑
```

**根本原因:**
- `EngineAdapter` 接口只定义**方法契约**,缺少**基础设施抽象类**
- 各适配器的 `start()` / `dispose()` / 事件循环写法各自独立
- 协议特定细节 (如 Claude 的 NDJSON / Codex 的 RPC) 侵入适配器核心逻辑

**影响:**
新增引擎需要复制粘贴 ~80% 的基础设施代码，容易遗漏边界条件

---

#### **问题 B: 双端逻辑复用存在隐性断裂**

**现象:**
```typescript
// 桌面端 src/renderer/src/...
const computeRaceResume = race.resumeDirectly;

// 移动端 mobile/src/...  
const resume = !g.interrupted && g.stage !== 'done'; // ❌ 手写不同逻辑
```

**根本原因:**
- `@shared` 模块在移动端构建时未正确包含 (需.config.ts` 路径别名)
- 部分业务逻辑仍散落在各自端的组件中
- 缺少「共享逻辑缺失」的编译期守卫

**影响:**
双端行为不一致 bug 频发，修复周期长

---

#### **问题 C: Browser/Computer 服务层耦合过紧**

**当前结构:**
```
BrowserService (4419 行)
├── BrowserHost (独立 Chrome 管理)
├── Snapshot 系统 (UIA 树采集 + uid 注册表)
├── ApprovalCard (审批门控)
├── MCP Server 生成 (stdio 脚本物化)
└── HTTP Loopback (工具调用回路由径)

ComputerService (1540 行)
├── ComputerHost (DesktopSidecar 管理)
├── ScreenDiff (像素变化验证)
├── ApprovalCard (复写而非复用)
├── MCP Server 生成 (几乎相同脚本)
└── HTTP Loopback (几乎相同实现)
```

**问题:**
- 审批门禁逻辑、会话隔离、MCP 生成等**80% 代码重复**
- 无法共用一个 `ToolServiceBase` 抽象
- 平台差异 (截图方式/坐标映射) 应下沉到 Hook 而非主流程

---

#### **问题 D: 赛马模块过于庞大且职责不清**

**`RaceOrchestrator.ts` (1871 行):**
- 混杂了阶段流转、角色会话管理、提示词生成、审计结论解析、用量归并
- `runTurn()` 方法超过 300 行，包含引擎调用、错误重试、状态更新
- 测试文件 `*.test.ts` 分散在多个目录，缺乏集成测试视图

**根因:**
缺少明确的模块分层 → 所有逻辑堆积在一个类中

---

#### **问题 E: AI 开发工作流不规范**

**观察到的实践:**
- 无本地 pre-commit 门禁 → 改完才跑 lint/typecheck
- 单测覆盖不均 → 大部分改动只覆盖 happy path
- 缺乏「改动边界声明」机制 → 修改 A 功能意外破坏 B

**风险:**
AI 辅助开发时代，快速迭代更容易引入隐蔽 regression

---

## 二、架构优化方案

### 2.1 多引擎对接架构改进

#### **目标：将新增引擎接入成本降低 60%**

#### 方案设计:

**Step 1: 创建 EngineAdapterBase 抽象基类**

```typescript
// src/main/engine/core/EngineAdapterBase.ts

/** 
 * 引擎适配器通用基础设施 — 抽取跨适配器的共性逻辑。
 * 各引擎只需继承并实现少量抽象方法即可接入。
 */
export abstract class EngineAdapterBase implements EngineAdapter {
  protected readonly sessionId: string;
  protected readonly cwd: string;
  protected childProcess?: ChildProcess;
  protected eventLoop?: AsyncQueue<EngineEvent>;
  private disposeController = new AbortController();
  
  // === 生命周期管理（所有适配器共用）===
  async start(): Promise<{ engineSessionId: string }> {
    this.validatePreconditions();
    const engineId = await this.spawnInner();
    await this.initEventLoop();
    return { engineSessionId: engineId };
  }
  
  async dispose(): Promise<void> {
    this.disposeController.abort();
    if (this.childProcess) {
      await killEngineTree(this.childProcess.pid);
      // 等待进程退出（带超时保护）
      await this.waitForProcessExit();
    }
  }
  
  // === 事件循环模板（各适配器实现解析钩子）===
  protected abstract async initEventLoop(): Promise<void>;
  protected abstract parseEvent(line: string): EngineEvent | null;
  
  // === 默认实现（可被覆盖）===
  protected createChildProcess(cmd: string, args: string[]): ChildProcess {
    return spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  }
  
  protected sendToStdin(data: unknown): void {
    this.childProcess!.stdin.write(JSON.stringify(data) + '\n');
  }
}
```

**使用示例：**
```typescript
// src/main/engine/dsh/DshAdapter.ts

export class DshAdapter extends EngineAdapterBase {
  protected async spawnInner(): Promise<string> {
    const cmd = await resolveDshCli();
    const args = ['--mode', 'rpc-ui', '--cwd', this.cwd];
    this.childProcess = this.createChildProcess(cmd, args);
    
    // 协议特定：初始化 dsh session
    this.sendToStdin({ type: 'session/init', cwd: this.cwd });
    return 'dsh-' + randomUUID();
  }
  
  protected parseEvent(line: string): EngineEvent | null {
    const msg = JSON.parse(line);
    switch (msg.type) {
      case 'turn/started': return { type: 'turn.started', ...msg };
      case 'text/delta': return this.buildTextDelta(msg);
      // ... 其他事件
      default: return null;
    }
  }
}
```

**预期收益：**
- 新引擎只需关注 `spawnInner` + `parseEvent` 两个方法
- 进程管理/事件循环/Dispose 语义自动继承
- 减少重复代码约 **~600 行/引擎**

---

#### **Step 2: 协议解析器工厂模式**

**问题**: 各引擎协议格式差异大 (NDJSON / RPC / stream-json)
**解决**: 提取协议解析为独立模块，适配器通过配置注入

```typescript
// src/main/engine/protocol/ProtocolParser.ts

export interface ProtocolParser {
  /** 一行文本 → EngineEvent | null (null 表示该行不足以成帧) */
  parse(line: string): EngineEvent | null;
  /** 解析器是否期望更多行（用于增量缓冲）*/
  isPartial: boolean;
}

// src/main/engine/protocol/NdjsonParser.ts

export class NdjsonParser implements ProtocolParser {
  private buffer = '';
  isPartial = false;
  
  parse(line: string): EngineEvent | null {
    this.buffer += line;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const frame = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      try {
        return this.convertToEngineEvent(JSON.parse(frame));
      } catch {
        this.isPartial = true;
        return null;
      }
    }
    this.isPartial = true;
    return null;
  }
  
  protected abstract convertToEngineEvent(raw: Json): EngineEvent;
}

// 各适配器通过 DI 容器注入对应 parser
constructor(private parser: ProtocolParser) {}
```

**收益:**
- 新增引擎无需重写事件循环，只需提供 `convertToEngineEvent`
- 协议解析器可单元测试（独立于进程生命周期）

---

### 2.2 双端复用架构加固

#### **问题根源诊断：**

当前 `mobile/vite.config.ts` 已配置 `@shared` 别名，但实际使用时仍有断裂：
- 部分业务逻辑写成桌面端特有（依赖 Electron APIs）
- 类型定义混入平台特定字段导致移动端打包失败

#### **解决方案：**

**Step 1: 建立「纯逻辑层 / UI 层」强制分离**

```
src/shared/           ← 纯 TS 逻辑，无任何平台依赖
  ├─ types.ts         ← 统一类型定义
  ├─ race.ts          ← 赛马领域模型
  ├─ subagentStream.ts← 子代理过程流组装
  └─ ...

src/renderer/src/     ← 桌面端 UI 层（React + Electron）
  └─ components/

mobile/src/           ← 移动端 UI 层（React Native/PWA）
  └─ screens/
```

**规则：**
- `src/shared/*` 禁止 import `electron` / `@renderer/*` / `@mobile/*`
- 若某功能需要平台 API，必须在 `src/shared` 内定义为**抽象接口**,由 UI 层实现注入

**Step 2: 编译期守卫 - 检测违规 import**

```javascript
// scripts/check-imports.mjs

const FORBIDDEN_IMPORTS = {
  shared: ['electron', '@renderer/', '@mobile/'],
  renderer: [], // 桌面允许导入
  mobile: []    // 移动端允许导入
};

// AST 扫描每个 .ts/.tsx 文件
// 若违反规则则 build fail
```

**Step 3: 双端测试用例必须覆盖共享层**

```bash
# 在 CI 中跑 vitest --dir src/shared
# 确保领域逻辑被两端同时测试
```

---

### 2.3 Browser / Computer 服务层重构

#### **目标：消除 80% 重复代码**

#### 新架构设计:

```
src/main/tools/               ← 新建通用工具服务层
  ├── ToolServiceBase.ts      ← 抽象基类
  │   ├── 会话隔离桶管理
  │   ├── 审批门禁调度
  │   ├── MCP 服务器生成
  │   └── HTTP loopback 路由
  │
  ├── BrowserService.ts       ← 继承自 Base
  │   └── 浏览器平台差异实现
  │       ├── Snapshot采集 (UIA vs Playwright)
  │       └── 截图方式 (CDP vs desktopCapturer)
  │
  └── ComputerService.ts      ← 继承自 Base
      └── 桌面平台差异实现
          ├── tree 遍历 (UI Automation vs X11)
          └── 坐标映射 (screen DPI 转换)
```

**抽象基类示例：**

```typescript
// src/main/tools/ToolServiceBase.ts

export abstract class ToolServiceBase<TAction> {
  protected sessions = new Map<string, SessionBucket>();
  protected approvals = new ApprovalScheduler();
  protected mcpServer: McpServer | undefined;
  
  // === 通用会话隔离 ===
  ensureSession(sessionId: string): SessionBucket {
    if (!this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, new SessionBucket());
    }
    return this.sessions.get(sessionId)!;
  }
  
  // === 通用审批门禁 ===
  async gateAction(
    action: TAction, 
    sessionId: string, 
    preview: ActionPreview
  ): Promise<ApprovedAction> {
    const mode = await this.getPermissionMode(sessionId);
    
    if (isAutoApprove(mode)) {
      return this.execute(action);
    }
    
    // 弹出审批卡
    const approved = await this.approvals.request(preview);
    if (approved) return this.execute(action);
    throw new Error('User denied tool use');
  }
  
  // === MCP 工具标准暴露 ===
  registerMcPServer(): void {
    const script = this.generateMcPScript(); // 子类实现
    writeFileSync(MCP_SCRIPT_PATH, script);
    
    this.mcpServer = new McpServer({
      command: 'node',
      args: [MCP_SCRIPT_PATH]
    });
  }
  
  // === 子类必须实现的平台差异钩子 ===
  protected abstract execute(action: TAction): Promise<unknown>;
  protected abstract generateMcPScript(): string;
  protected abstract computePreview(action: TAction): ActionPreview;
}
```

**迁移计划：**
1. 抽出 `ApprovalScheduler` / `SessionBucket` / `McpServer` 到 `/tools`
2. `BrowserService` 继承后只保留 CDP 相关逻辑
3. `ComputerService` 继承后只保留 UIA/X11 相关逻辑

---

### 2.4 赛马模块解耦

#### **现状分析：**

`RaceOrchestrator.ts` (1871 行) 承担了过多责任：
- 状态机流转
- 引擎会话管理
- 提示词工程
- 审计结论解析
- 用量统计归并

#### **重构目标：按垂直域拆分**

```
src/main/race/
  ├── RaceOrchestrator.ts        ← 协调器（仅控制流程）
  ├── RaceStateMachine.ts        ← 状态管理（stage → nextStage）
  ├── RaceRoleManager.ts         ← 角色会话生命周期
  ├── RacePrompts.ts             ← 提示词生成（已独立，保持）
  ├── RaceAuditParser.ts         ← 审计结论解析（Extracted）
  ├── RaceUsageAggregator.ts     ← 用量统计（Extracted）
  └── RaceViewProjection.ts      ← 双端投影（Shared）
```

**抽取示例：RaceAuditParser.ts**

```typescript
// src/main/race/RaceAuditParser.ts

export class RaceAuditParser {
  /** 从审计员回合正文中提取结论 */
  parse(auditTranscript: string): AuditConclusion {
    const verdict = this.extractVerdict(auditTranscript);
    const fixes = this.extractFixItems(auditTranscript);
    
    return {
      passed: verdict === 'PASS',
      fixableIssues: fixes.filter(f => f.actionable),
      nonActionable: fixes.filter(f => !f.actionable)
    };
  }
  
  private extractVerdict(text: string): 'PASS' | 'FAIL' | 'UNKNOWN' {
    // Regex 匹配契约关键词
    return text.match(/VERDICT:\s*(PASS|FAIL)/i)?.[1] ?? 'UNKNOWN';
  }
}
```

**好处：**
- `RaceOrchestrator` 降至 ~800 行，专注流程编排
- 各子模块可独立单元测试
- 审计解析逻辑可被定时任务等其他模块复用

---

### 2.5 AI 开发工作流规范

#### **门禁体系建设：**

**Step 1: 本地 pre-commit 钩子（强制）**

```bash
# .git/hooks/pre-commit
#!/bin/bash
node scripts/scope-guard.mjs --init      # 声明本会话改动范围
npm run lint                             # oxlint 秒级检查
npm run typecheck                        # 类型检查（阻塞提交）
```

**Rule:**
- 未声明 `allowed` 范围的改动拒绝 commit
- 越界修改必须先回退或补充声明

---

**Step 2: 单测质量门禁**

```javascript
// scripts/test-policy.mjs

/**
 * 测试执行分级策略：
 *  - Dev 态：运行 affected tests（--changed）
 *  - CI 静态 lane: scope:check + typecheck
 *  - CI 行为 lane: test/packGate.smoke.test.ts (秒级)
 *  - Release only: npm test (全量，需用户确认)
 */

```

**契约 417 强制执行：**
- Agent 开发时**只跑定向单测**（避免 8 核满载下超时误报）
- 全量测试仅在发布入口（`dist` / `dist:win`）自动触发
- 本地手动全量前必须先跑 `packGate.smoke.test.ts` 自检基建

---

**Step 3: 改动边界声明（Dev 会话专属）**

```json
// .dev/scope-session-abc123.json
{
  "task": "重构 BrowserService 审批逻辑",
  "allowed": [
    "src/main/browser/BrowserService.ts",
    "src/main/browser/policy.ts",
    "src/main/browser/*.test.ts"
  ],
  "acceptance": [
    "连续 write 操作审批卡复用最近截图",
    "auto/yolo 模式下 bypass 审批闸"
  ]
}
```

**工具：** `node scripts/scope-guard.mjs --watch`
- 实时监控文件系统变更
- 触及未声明文件时立即告警

---

**Step 4: 缺陷记录规范化**

```
.agents/notes/<feature-name>.md
├── ## Problem
├── ## Decision
├── ## Check
├── ## Alternatives considered（必写）
└── ## References
```

**门禁：** `npm run notes:guard` 会校验该目录下每份笔记都有 `Alternatives` 章节

---

## 三、实施路线图

### 优先级排序

| 项目 | 影响面 | 工作量 | 推荐顺序 |
|------|--------|--------|----------|
| 1. EngineAdapterBase | 7 个适配器 + 未来引擎 | 中等 (1 周) | 🔴 高 |
| 2. 双端复用加固 | 所有跨端功能 | 小 (3 天) | 🟡 中 |
| 3. Browser/Computer 抽离 | 工具服务层 | 大 (2 周) | 🟢 低 |
| 4. 赛马模块解耦 | 赛马模块内部 | 中等 (1 周) | 🟡 中 |
| 5. AI 工作流门禁 | 工程效能 | 小 (3 天) | 🔴 高 |

---

### 具体行动计划

#### **Phase 1: 引擎抽象基类 (Week 1)**
- Day 1-2: 设计 `EngineAdapterBase` 接口 + 模板方法
- Day 3-4: 迁移 DSH 适配器为试点（最小改动验证）
- Day 5: 编写迁移指南 + 团队培训

#### **Phase 2: 双端加固 (Week 1)**
- Day 1: 添加 `scripts/check-imports.mjs`
- Day 2: 扫描 `mobile/src` 发现违规 import
- Day 3: 修复断裂点（移动 `computeRaceResume` 到 shared）

#### **Phase 3: 工具服务层重构 (Week 2-3)**
- Week 2: 建立 `/tools` 目录 + 抽取 `ToolServiceBase`
- Week 3: 逐步迁移 Browser/Computer 至继承体系

#### **Phase 4: 赛马解耦 (Week 4)**
- Day 1-3: `RaceAuditParser` / `RaceUsageAggregator` 提取
- Day 4-5: 重组 `RaceOrchestrator` 调用链路

#### **Phase 5: 工作流门禁 (Week 1 & Parallel)**
- Day 1: 安装 pre-commit 钩子 + scope-guard
- Day 2: 配置 CI lane 分工（static/behavior/coverage）
- Day 3: 团队宣导 + 文档沉淀

---

## 四、预期收益

### 量化指标

| 指标 | 当前 | 目标 | 提升 |
|------|------|------|------|
| 新增引擎接入时间 | ~5 人日 | ~2 人日 | **60%** |
| 双端 bug 复发率 | 高 | 低 | **下降 70%** |
| 工具服务层代码重复度 | 80% | <20% | **削减 4/5** |
| 赛马拉齐审查耗时 | 4h | 1.5h | **62.5%** |
| AI 开发回归频率 | 常现 | 偶发 | **下降 80%** |

### 质化收益

1. **维护性提升**
   - 清晰的模块化边界 → 改 A 不会炸 B
   - 共享件收敛 → 一处修全受益

2. **扩展性增强**
   - 新增引擎只需关注协议适配
   - 新增工具只需实现抽象钩子

3. **团队协作优化**
   - 改动范围显式声明 → Code Review 更高效
   - 测试门禁自动化 → QA 前置

4. **AI 协同友好**
   - 规范化的代码结构 → AI 上下文理解更准
   - 完备的注释与文档 → AI 建议更可信

---

## 五、风险与缓解

### Risk 1: 向后兼容性问题

**场景:** 重构 `EngineAdapterBase` 可能影响已有适配器行为

**缓解:**
- 先写充分单测覆盖现有逻辑
- 迁移逐个进行（DSH 试点 → 逐一平移）
- 保留旧版作为 fallback 1 个 sprint

---

### Risk 2: 团队学习曲线

**场景:** 抽象层增加复杂度，新人上手难度上升

**缓解:**
- 编写详尽的架构决策记录 (ADR)
- 录制演示视频讲解设计意图
- 设立「架构顾问」角色答疑

---

### Risk 3: 重构期间引入新 bug

**场景:** 大规模代码搬迁期间稳定性下降

**缓解:**
- 每次小步提交 + 即时 CI 反馈
- 优先保障核心路径（prompt → response）
- 灰度发布策略（先切非关键引擎）

---

## 六、总结

本次架构优化的核心思想是：

> **「抽取共性、分离差异、明确边界、强化守卫」**

通过系统化重构，使 cyberslots 在未来 2-3 年内仍能保持高开发效率、低维护成本，成为真正的企业级 AI 多引擎协作平台。

---

## 附录：资源

- [AGENTS.md](../../../AGENTS.md) - 现有契约索引
- [docs/agents/architecture.md](./architecture.md) - 子系统速览
- [src/main/engine/EngineAdapter.ts](../../../src/main/engine/EngineAdapter.ts) - 接口定义真源
- [src/shared/types.ts](../../../src/shared/types.ts) - 跨端类型规范
- [scripts/scope-guard.mjs](../../../scripts/scope-guard.mjs) - 改动范围守卫
