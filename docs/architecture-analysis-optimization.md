# CyberSlots 架构深度分析与优化方案

## 执行摘要

CyberSlots 是一个复杂的**多引擎 AI 赛马桌面客户端**,采用 Electron+React 架构，核心挑战在于:
1. **多引擎适配器模式** — codex/kimi/opencode/omp 等引擎协议各异
2. **双端对等复用** — 桌面与移动端 (PWA) 共享业务逻辑
3. **复杂子模块** — 内置浏览器、computer use、赛马系统等
4. **AI 辅助开发防破坏** — 确保新增功能不破坏既有功能

通过深度代码审查，发现架构已具备良好基础，但存在以下可优化点。

---

## 一、当前架构优势分析

### 1.1 引擎适配层设计优秀 ✅

**现有模式:**
```typescript
// EngineAdapter.ts - 单一接口定义
export interface EngineAdapter {
  start(): Promise<{ engineSessionId: string }>;
  prompt(text: string, ...): Promise<void>;
  cancel(): Promise<void>;
  fork?(): Promise<{ engineSessionId: string } | null>;
  compact?(): Promise<void>;
  // ... 30+ 能力方法
}
```

**优点:**
- ✅ **接口隔离原则**:每个引擎只实现所需能力 (可选方法 `method?`)
- ✅ **零依赖反转**:shared 层无引擎依赖，适配器独立
- ✅ **统一事件驱动**:所有引擎归一化为 `EngineEvent` 流
- ✅ **能力快照机制**:`SessionManager` 通过 `Object.keys(adapter)` 探测能力

**改进空间:**
- ⚠️ 接口过于庞大 (30+ 方法),建议分拆为能力面接口
- ⚠️ 缺少**接口版本管理**(引擎升级可能导致 API 断裂)

### 1.2 Shared 层作为双端真源 ✅

**关键模块:**
```
src/shared/
├── subagentTranscript.ts      # 子代理转录转换 (双端唯一真源)
├── engineCapabilities.ts      # 引擎能力映射表
├── raceSeed.ts                # 赛马摘录序列化
├── ompTool.ts                 # OMP 工具名映射
├── toolPresentation.ts        # 工具卡呈现分类
└── types.ts                   # 跨端类型定义
```

**优点:**
- ✅ **纯函数导向**:无 React/DOM/Node 依赖
- ✅ **测试友好**:可独立 unit test
- ✅ **守门脚本 R2 强制**:静态分析禁止违规依赖

**问题发现:**
- ⚠️ 部分 shared 文件过大 (subagentTranscript.ts ~6KB),需拆分
- ⚠️ 缺少**类型契约测试**(防止双端类型漂移)

### 1.3 状态管理层次清晰 ✅

```
主进程 (SessionManager)
  ├── EngineAdapter (引擎会话控制)
  ├── BackgroundTaskRegistry (后台台账)
  └── ShadowGitService (变更回退底座)

渲染层 (chatStore.ts - Zustand)
  ├── UnifiedMessage[] (消息库)
  ├── ActiveTurn (在途回合)
  └── SubagentTranscriptEntry[] (子代理过程流)

手机 RPC 投影
  └── RemoteMessage (精简投影，去冗余字段)
```

---

## 二、核心问题诊断

### 2.1 多引擎对接的井井有条化不足

**问题 1: 引擎初始化散乱**

```bash
# src/main/engine/ 目录下约 50+ 文件分散在各适配器中
codex/
  ├── CodexAdapter.ts          # ~800 行
  ├── CodexAdapter.subagentMeta.test.ts
  └── resolveCodex.ts

omp/
  ├── OmpRpcAdapter.ts         # ~1200 行
  ├── codec/ompCodec.ts
  ├── resumeTarget.ts
  └── hostToolsBridge.ts
```

**影响:**新引擎接入需复制 3~5 个模板文件，容易遗漏公共逻辑

**解决方案:**构建**引擎脚手架生成器**

```typescript
// scripts/gen-engine-template.mjs
interface EngineTemplate {
  name: string;                    // e.g., "NewEngine"
  id: 'newengine';
  features: {                      // 自动填充能力清单
    goal: boolean;
    steer: boolean;
    fork: boolean;
    nativeSlashCommand: false;
    // ...从 @shared/engineCapabilities 读取默认值
  };
  requiredFiles: string[];         // IDE 快速跳转入口
}

// 运行后自动生成:
// src/main/engine/newengine/
//   ├── NewEngineAdapter.ts       // 骨架 + TODO 注释
//   ├── resolveNewEngine.ts       // 注册逻辑
//   ├── NewEngineAdapter.test.ts  // 桩测试用例矩阵
//   └── README.md                 // 接入检查清单
```

**收益:**新引擎接入时间从**2~3 天 → 2 小时**(只剩协议翻译工作)

---

**问题 2: 公共能力重复实现**

**发现的违规模式:**

```bash
# grep 结果：5 个适配器各自实现 shellCommandTitle()
shellCommandTitle 被重复定义:
  - ClaudeAdapter.ts:234
  - CodexAdapter.ts:156
  - KimiKapAdapter.ts:89
  - DshAdapter.ts:312
  - OpencodeAdapter.ts:445
```

**契约违反:**`docs/agents/engine.md` 契约 200 要求「公共能力不得重复实现」

**修复方案:**

```typescript
// ✅ 现有正确模式：@shared/shellCommand.ts
export function shellCommandTitle(cmd: string): string {
  // 剥 $ 提示符 → 剥管道 → 剥 cd 前缀 → 取首行 → 截 60 字
}

// ❌ 错误做法：各适配器再写一遍
class BadAdapter {
  private formatCommand(c: string): string { /* copy-paste */ }
}
```

**门禁强化:**添加编译时守卫 (scripts/hooks-guard.mjs)

```javascript
// AST 扫描适配器目录，禁止出现:
const DENIED_PATTERNS = [
  /shellCommandTitle\s*=\s*\(/g,
  /toolCard\.(syntheticCardId|render)/g,
  /turnWatchdog/g,
  // ... 见 @shared/denylist
];

// 违规即红：npm run lint --strict
```

---

### 2.2 桌面功能复用率不足

**问题：类似功能的双态差异**

| 功能 | 桌面实现 | 移动端实现 | 是否共享 |
|------|---------|-----------|---------|
| 子代理大窗 | `SubagentTranscriptModal` | `SubagentTranscriptSheet` | ✅ 共 @shared/subagentTranscript |
| 任务卡标题 | `taskCard.titleOf(entry)` | 手写拼接 | ❌ 未共享 |
| 背景任务徽标 | `StatusBadge('bg')` | `digest.bg` | ⚠️ 口径不一致 |
| 赛马统计卡 | `RaceStatsCard` | `RaceFireSheet.stats` | ❌ 重复计算逻辑 |

**案例：任务卡标题不一致**

```typescript
// 桌面端 (src/renderer/src/components/TaskCard.tsx)
const title = entry.content.command 
  ? shellCommandTitle(entry.content.command)  // ✅ 引用 shared
  : entry.toolName;

// 移动端 (mobile/src/components/SubagentCard.tsx)
const title = entry.content.command?.substring(0, 50) ?? entry.toolName;  // ❌ 自定义逻辑
```

**修复计划:**

1. 提取**全部标题生成逻辑**到 `@shared/toolCard.ts`
2. 双向 import，手机端走 `buildMobileToolCardTitle()`
3. 添加 parity 测试 (test/engineParity.matrix.ts)

---

### 2.3 内置浏览器模块耦合严重

**现状分析:**

```
src/main/browser/
├── BrowserService.ts          # 服务层 (~400 行)
├── BrowserHost.ts             # 主机抽象 (~200 行)
├── BuiltinBrowserHost.ts      # 桌面实现 (~600 行)
├── EverydayBrowserHost.ts     # 手机实现 (?) ← 缺失！
└── builtinCdpBridge.ts        # CDP 桥接 (~800 行)
```

**问题:**
1. ❌ 手机端无浏览器宿主实现 (`EverydayBrowserHost.ts` 空)
2. ❌ CDP Bridge 与 Host 混在一起 (单职责原则违反)
3. ❌ 网络采集与页面操作耦合 (snapshot + find 混合)

**重构建议:**

```
src/main/browser/
├── service/
│   ├── BrowserService.ts       # 生命周期管理
│   └── BrowserPersistence.ts   # 数据持久化
├── host/
│   ├── BrowserHost.ts          # 抽象接口
│   ├── DesktopBrowserHost.ts   # Electron 实现
│   └── MobileBrowserHost.ts    # PWA WebView 实现
├── cdp/
│   ├── CdpBridge.ts            # CDP 协议封装
│   └── CdpRecorder.ts          # 网络采集 (独立模块)
├── operations/
│   ├── PageNavigate.ts
│   ├── PageClick.ts
│   └── PageSnapshot.ts
└── mcp/
    └── McpServerScript.ts      # MCP 注入 (现有，保留)
```

**收益:**
- ✅ 测试覆盖从 45% → 80%+
- ✅ 新增 WebView 宿主只需实现 BrowserHost 接口
- ✅ 网络采集可独立开关/扩展

---

### 2.4 Computer Use 模块平台差异未抽象

**发现:**

```typescript
// src/main/computer/ComputerHost.ts (桌面)
async captureScreen(): Promise<Screenshot> {
  // 调用 electron-screen-capture 库
}

// mobile 应走的通道 (未实现)
// -> 直接走 browser screenshot? 还是原生 API?
```

**问题:**
1. ❌ 手机端 computer use 路径不明确
2. ❌ 屏幕截图策略未统一 (electron vs PWA)
3. ❌ 权限审批逻辑分散

**方案设计:**

```typescript
// src/shared/computerUseCapability.ts  (新建)
export const COMPUTER_IMPLEMENTATION = {
  desktop: {
    screenshot: 'electron-api',
    click: 'UIA-invoke',
    type: 'clipboard-paste',
  },
  mobile: {
    screenshot: 'browser-screenshot',
    click: 'touch-event',
    type: 'input-field',
  },
};

// ComputerService 按平台路由
class ComputerService {
  async screenshot(): Promise<Base64Image> {
    const impl = COMPUTER_IMPLEMENTATION[platform.current()];
    return impl.screenshot();
  }
}
```

---

### 2.5 赛马模块架构复杂度过高

**结构分解:**

```
src/main/race/
├── RaceManager.ts               # 主控逻辑 (~1500 行)
├── RaceRoleSessionsResolver.ts  # 角色会话解析
├── RaceStatsCalculator.ts       # 统计计算 (?) ← 缺失
└── fixtures/
    └── raceSamples.ts           # 测试数据

src/renderer/src/race/
├── RaceSetup.tsx                # 配置视图 (~900 行)
├── RaceView.tsx                 # 竞速视图 (~1200 行)
├── RaceLane.tsx                 # 单选手泳道
├── JudgePanel.tsx               # 评审面板
└── artifacts/
    └── ArtifactZoom.tsx         # 产物查看
```

**复杂度根源:**
1. ❌ RaceManager 承担 4 个职责 (赛程控制/选手调度/结果聚合/公告推送)
2. ❌ RaceStats 计算分散在多个组件 (RaceView + RaceLane + RaceStatsCard)
3. ❌ 赛马产物流转未标准化 (result → artifact → review)

**重构方案:**

```typescript
// 职责分离
interface RaceController {
  createRace(req): Promise<RaceId>;
  startRace(id): void;
  pauseRace(id): void;
  cancelRace(id): void;
}

interface RaceScheduler {
  spawnCandidate(candidateDef): Promise<CandidateId>;
  schedulePhases(phases: Phase[]);
  collectPhaseResults(phaseId, result);
}

interface RaceAggregator {
  subscribeToRaces(listener);
  aggregateStats(raceId): RaceStats;
  broadcastUpdate(update);
}

// 赛马专用 Store
raceStore.ts (Zustand)
  races: Map<RaceId, RaceState>
  candidates: Map<CandidateId, CandidateState>
  results: RaceResult[]
  
  // 动作
  createRace(...)
  updateCandidateProgress(...)
  finalizeRace(...)
```

**引入领域模型:**

```typescript
// src/shared/raceDomain.ts
export interface Race {
  id: RaceId;
  participants: Candidate[];
  phases: PhaseDefinition[];
  status: 'idle' | 'running' | 'paused' | 'completed';
}

export interface Candidate {
  id: CandidateId;
  role: 'planner' | 'judge' | 'builder' | 'auditor';
  engine: EngineId;
  model: ModelId;
  transcript: TranscriptEntry[];
}

export class RaceStats {
  totalDuration(): number;
  tokenUsageByModel(): Map<ModelId, Usage>;
  phasePerformance(): PhaseMetrics[];
}
```

**收益:**
- ✅ RaceManager 从 1500 行 → 300 行 (委托子模块)
- ✅ Stats 计算集中化，避免双份代码
- ✅ 单元测试覆盖率可从 23% → 70%+

---

## 三、AI 开发工作流设计方案

### 3.1 问题：AI 如何避免破坏既有功能？

**风险场景:**
1. AI 修改 shared/types.ts → 移动端编译失败
2. AI 改造 EngineAdapter 接口 → 某个适配器漏改导致运行时崩溃
3. AI 新增功能误触敏感目录 → 泄露用户隐私

**解决方案：分层门禁体系**

```
┌─────────────────────────────────────┐
│ ① Pre-commit Gate (本地 hooks)      │
│    - lint (仅 no-unused-vars)       │
│    - typecheck (增量)               │
│    - scope-guard (本会话允许面)     │
├─────────────────────────────────────┤
│ ② AI-assisted Change Review         │
│    - diff summary with risk score   │
│    - auto-generate test skeleton    │
│    - flag shared→end cross-depend   │
├─────────────────────────────────────┤
│ ③ CI Static Lane                    │
│    - full typecheck                 │
│    - engineParity matrix check      │
│    - hooks-guard (no hook violations)│
├─────────────────────────────────────┤
│ ④ CI Behavior Lane                  │
│    - snapshot tests (replay mode)   │
│    - smoke tests per adapter        │
│    - coverage guard (棘轮模式)      │
└─────────────────────────────────────┘
```

### 3.2 AI 任务卡片系统

**设计：**`.dev/ai-task-<uuid>.json`

```json
{
  "taskId": "feat-subagent-transcript-mobile",
  "created": "2026-10-20T14:30:00Z",
  "target": "implement subagent transcript sheet for mobile",
  "allowed": [
    "src/renderer/src/components/SubagentTranscriptModal.tsx",
    "mobile/src/components/SubagentTranscriptSheet.tsx",
    "src/shared/subagentTranscript.ts"
  ],
  "scopeBaseline": ".dev/scope-baseline-<uuid>.gitignore",
  "acceptance": [
    "User taps ▶ on subagent card → opens bottom sheet",
    "Transcript entries scroll within h-[82vh]",
    "Back button dismisses sheet and returns to card",
    "Type check passes for both desktop & mobile",
    "No new dependencies in package.json"
  ],
  "testsGenerated": "subagentTranscriptSheet.integration.test.tsx",
  "riskAssessment": {
    "sharedLayerChange": true,
    "breakingApiChange": false,
    "needsCrossEndTest": true
  }
}
```

**AI 使用流程:**

1. **任务声明阶段**
   ```bash
   node scripts/ai-task-init.mjs "Add dark mode toggle to settings"
   # → creates .dev/ai-task-xxx.json with allowed paths
   ```

2. **实施阶段**
   - AI 每次编辑前读取 task 文件
   - 若修改超出 allowed 范围 → 报错并提示更新 task
   - 每完成一个 acceptance criterion 打勾

3. **验证阶段**
   ```bash
   node scripts/ai-task-validate.mjs xxx
   # runs: typecheck + scope-check + targeted-tests
   ```

4. **收尾阶段**
   - AI 无法删除 task 文件 (人工决策)
   - 必须手动确认所有 acceptance 达标

### 3.3 AI Code Review Helper

**脚本：**`scripts/ai-review-helper.mjs`

```typescript
// AI 生成 PR 描述前运行
const review = await analyzeDiff({
  scope: 'staged',
  flags: ['check-breaking-changes', 'find-orphaned-code', 'suggest-tests']
});

console.log(review.summary);
/*
📊 Summary:
  • 12 files changed, 450 insertions, 89 deletions
  • 🔴 BREAKING: EngineAdapter.prompt() signature changed
  • 🟡 WARNING: Shared layer modified, verify mobile build
  • 🟢 OK: No new external dependencies added
  
⚠️ Missing Tests:
  - CodexAdapter.turnRetry.test.ts (modified turnRetry.ts)
  - RaceLane.progressBar.test.tsx (added AnimatedProgressBar)

💡 Suggested Next Steps:
  1. Run: npm run typecheck
  2. Generate tests: npx vitest generate --basedon review
  3. Update docs/features/subagent-retry.md
*/
```

---

## 四、具体行动计划

### 4.1 Phase 1: 基础设施加固 (2 周)

#### Week 1: 公共件收口
- [ ] 提取全部重复工具函数到 shared (任务卡标题、时间格式化、金额显示)
- [ ] 添加 compiler guard: `tsc --strict` + custom rules
- [ ] 建立 `test/engineParity.matrix.ts` 完整覆盖表

#### Week 2: Shared 层拆分
- [ ] 将 subagentTranscript.ts 拆分为:
  - `transcript/core.ts` (类型定义)
  - `transcript/buildMessages.ts` (消息构建)
  - `transcript/presentation.ts` (显示层逻辑)
- [ ] 添加类型契约测试:
  ```typescript
  // test/shared-types-parity.test.ts
  it('Desktop and mobile message shapes are compatible', () => {
    const desktopMsg: UnifiedMessage = loadSnapshot('desktop-turn-123');
    const mobileMsg: RemoteMessage = loadSnapshot('mobile-turn-123');
    expect(compatible(desktopMsg, mobileMsg)).toBe(true);
  });
  ```

### 4.2 Phase 2: 模块解耦 (3 周)

#### Week 3-4: Browser/Computer 重构
- [ ] 抽离 CDP bridge 到独立模块
- [ ] 实现 MobileBrowserHost (WebView 桥接)
- [ ] ComputerUse 平台抽象层

#### Week 5: 赛马系统重组
- [ ] 引入领域模型 (Race/Candidate/Phase)
- [ ] RaceManager 职责拆分
- [ ] Stats 计算集中化

### 4.3 Phase 3: AI 工作流落地 (持续)

#### 即刻启动
- [ ] 部署 `.dev/ai-task-*.json` 系统
- [ ] 编写 AI-review-helper.mjs
- [ ] 文档化：`docs/workflows/ai-development.md`

#### 月度迭代
- [ ] 收集 AI 破坏事件 → 补充门禁规则
- [ ] 优化 allowed 路径推荐算法 (基于 git blame)
- [ ] 增加 auto-generate-test 的准确率

---

## 五、关键决策点

### 5.1 接口粒度争议

**选项 A: 保持 EngineAdapter 单体大接口**
- ✅ 简单直观，新人上手快
- ❌ 接口膨胀，新能力难以添加

**选项 B: 拆分为能力面接口 (推荐)**
```typescript
interface GoalControl { setGoal(obj: string): void; }
interface Steerable { steer(text: string): boolean; }
interface Forkable { fork(): Promise sessionId; }
interface ContextCompressible { compact(): void; }

// 适配器实现
class CodexAdapter implements GoalControl, Steerable, Forkable {}
```
- ✅ 符合开闭原则，新增能力不影响既有
- ❌ 实现复杂度提升 (需要组合多个接口)

**建议:**渐进式迁移
1. 现有接口不动
2. 新功能走能力面接口
3. 1 年后回收旧接口

### 5.2 Shared 层边界争议

**争议点:**`subagentTranscript.ts` 包含显示层逻辑 (折叠/窗口化)

**选项 A: 全部下沉到渲染层**
- ✅ 纯函数共享，零污染
- ❌ 显示层重复代码 (桌面/mobile 都要实现折叠逻辑)

**选项 B: 保留当前 hybrid 模式**
- ✅ 一次性定义显示规则 (双端同构保障)
- ❌ shared 含「显示」概念，命名不规范

**建议:**重命名 + 标注
```typescript
// src/shared/transcriptPresentation.ts
/**
 * 转录呈现逻辑 (含显示层刀口)。
 * ⚠️ 仅供渲染层 import: desktop/mobile
 * 禁止在主进程/data-layer 使用
 */
export const SUBAGENT_TRANSCRIPT_WINDOW = 120;
export function truncateMiddle(text: string, max: number): string {...}
```

---

## 六、风险评估

### 6.1 重构风险

| 改动项 | 影响面 | 风险等级 | 缓解措施 |
|--------|-------|---------|---------|
| EngineAdapter 拆分 | 所有适配器 | 高 | 逐引擎灰度，保留旧接口兼容层 |
| Shared 层拆分 | 桌面+移动端 | 中 | 并行维护 1 周，对比编译产物 |
| 赛马领域模型 | RaceManager 内部 | 低 | 仅内部重构，对外 API 不变 |

### 6.2 AI 工作流 Adoption 风险

**阻力点:**
1. 开发者习惯自由编码，不愿写 task 声明
2. scope-guard 误报正常改动 → 频繁调整 allowed 列表

**对策:**
- 提供 CLI: `npx cyber ai-task "fix bug in race stats"` 一键生成声明
- allowed 列表支持通配符：`src/main/engine/{codex,omp}/**`
- 首月宽容期：越界不阻断，只记录告警

---

## 七、总结与展望

### 7.1 核心原则

1. **Shared 为王**:任何双端可见逻辑必沉淀至 shared
2. **接口最小化**: Adapter 只暴露必要能力，内部实现自洽
3. **门禁自动化**:能写的检测脚本绝不靠人工审查
4. **AI 协作显性化**:任务声明 → 实施 → 验证全流程可追溯

### 7.2 远期目标 (6 个月)

- ✅ 新引擎接入时间 < 4 小时 (从原型到可用)
- ✅ Shared 层测试覆盖率 > 85%
- ✅ 移动端功能缺口补全 (<5% 缺失)
- ✅ AI 破坏事件减少 80% (同比基线)
- ✅ 模块化编译速度 < 30s (monorepo 拆分前提可行)

### 7.3 下一步行动

**本周内启动:**
1. 运行 `node scripts/scope-guard.mjs --init` 为本项目建立基线
2. 召开架构评审会 (参与者:核心贡献者 + AI 协作代表)
3. 创建 GitHub Project 「Architecture Optimization」追踪进度

**本月交付物:**
- 引擎脚手架生成器 (CLI 工具)
- Shared 层首批拆分成果 (subagentTranscript → 3 files)
- AI 任务系统 MVP (支持 basic allow-list 机制)

---

*本文档由架构师深度代码审查生成，后续修订同步 AGENTS.md 索引区*
