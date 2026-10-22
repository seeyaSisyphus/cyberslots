# CyberSlots 架构优化实施手册

> **使用说明**: 本手册是面向 AI 开发者的**可执行指令集**。每阶段包含：
> - ✅ **前置检查** (必须满足的条件)
> - 📝 **执行步骤** (原子化操作清单)
> - 🚧 **关键卡点** (必须通过的门禁)
> - ✔️ **验收标准** (量化指标)
> 
> **规则**: 未通过卡点检查前禁止进入下一阶段；所有改动需伴随单测。

---

## Phase 1: EngineAdapterBase 抽象基类

### 🎯 目标
将新增引擎接入成本从 5 人日降至 2 人日，抽取跨适配器的共性逻辑到抽象基类。

### ✅ 前置检查
- [ ] 已阅读 `src/main/engine/EngineAdapter.ts` 接口定义
- [ ] 已阅读至少 3 个适配器实现 (Claude/Codex/DSH)
- [ ] 仓库无未解决的 git 暂存改动
- [ ] `npm run typecheck` 当前通过

---

### 📝 执行步骤

#### Step 1.1: 创建抽象基类骨架

**文件**: `src/main/engine/core/EngineAdapterBase.ts`

```typescript
/**
 * 引擎适配器通用基础设施 — 抽取跨适配器的共性生命周期管理逻辑。
 * 
 * 设计原则：
 * 1. 所有适配器必须继承此类而非直接实现 EngineAdapter 接口
 * 2. 子类只实现标记为 abstract 的方法 + 可选覆盖 protected 钩子
 * 3. dispose() 必须保证幂等（多次调用不抛错）
 */

import { spawn, type ChildProcess, type StdioStream } from 'node:child_process';
import { killEngineTree, awaitEngineTreeExit } from '../killTree';
import type { EngineAdapter, EngineEvent, EngineEventSink } from '../EngineAdapter';
import { log } from '../../log/logger';
import { sleep } from '../../util/async';

export abstract class EngineAdapterBase implements EngineAdapter {
  protected childProcess?: ChildProcess;
  private readonly sessionId: string;
  private readonly cwd: string;
  private disposeController = new AbortController();
  private eventHandlers: Map<string, EngineEventSink[]> = new Map();
  
  // ==================== 构造函数 ====================
  constructor(
    sessionId: string,
    cwd: string,
    private readonly onEvent: EngineEventSink
  ) {
    this.sessionId = sessionId;
    this.cwd = cwd;
  }
  
  // ==================== 生命周期模板方法 ====================
  
  /** 
   * 启动引擎会话 — 子类不应覆盖此方法，只需实现 spawnInner()
   */
  async start(): Promise<{ engineSessionId: string }> {
    if (this.childProcess) {
      throw new Error('Engine already started');
    }
    
    log.info('engine.spawn', `Starting engine for session ${this.sessionId} in ${this.cwd}`);
    
    try {
      // 1. 校验前置条件
      this.validatePreconditions();
      
      // 2. spawn 子进程（子类实现具体命令）
      const engineId = await this.spawnInner();
      
      // 3. 注册事件监听
      await this.initEventLoop();
      
      // 4. 发送初始化信号（可选，子类实现）
      await this.sendInitSignal?.();
      
      return { engineSessionId: engineId };
    } catch (err) {
      log.error('engine.spawn', `Failed to start engine: ${err}`, err);
      await this.cleanupProcess();
      throw err;
    }
  }
  
  /** 
   * 销毁引擎会话 — 不可被子类覆盖（保证 dispose 语义一致）
   */
  async dispose(): Promise<void> {
    if (!this.childProcess) {
      return; // 幂等：未启动时直接返回
    }
    
    log.debug('engine.dispose', `Disposing engine for session ${this.sessionId}`);
    
    // 1. 触发 abort 信号（子类 EventLoop 应监听）
    this.disposeController.abort();
    
    // 2. 等待子进程退出（带超时保护）
    const exitPromise = awaitEngineTreeExit(this.childProcess.pid);
    const timeoutPromise = sleep(5000).then(() => Promise.reject(new Error('Dispose timeout')));
    
    try {
      await Promise.race([exitPromise, timeoutPromise]);
      log.info('engine.dispose', `Engine exited cleanly for session ${this.sessionId}`);
    } catch (err) {
      log.warn('engine.dispose', `Force killing engine after timeout: ${err}`);
      // 强制杀进程（fallback）
      killEngineTree(this.childProcess.pid);
    } finally {
      this.childProcess = undefined;
      this.eventHandlers.clear();
    }
  }
  
  // ==================== 抽象方法（子类必须实现）====================
  
  /**
   *  spawn 子进程并返回引擎内部 ID
   *  @returns 引擎原生的 session/thread ID（用于 resume/fork）
   */
  protected abstract spawnInner(): Promise<string>;
  
  /**
   * 初始化事件循环 — 默认实现为读取 stdin/stdout 流
   * 子类可覆盖以使用自定义协议（如 RPC/WebSocket）
   */
  protected async initEventLoop(): Promise<void> {
    if (!this.childProcess) {
      throw new Error('Child process not initialized');
    }
    
    const stdout = this.getChildStdout();
    const buffer: Buffer[] = [];
    let partialLine = '';
    
    // 监听子进程输出
    stdout.on('data', (data: Buffer) => {
      const text = data.toString('utf-8');
      partialLine += text;
      
      let newlineIdx;
      while ((newlineIdx = partialLine.indexOf('\n')) >= 0) {
        const line = partialLine.slice(0, newlineIdx);
        partialLine = partialLine.slice(newlineIdx + 1);
        
        if (!line.trim()) continue;
        
        // 解析为 EngineEvent → 委派给子类
        const event = this.parseEvent(line);
        if (event) {
          this.dispatch(event);
        }
      }
    });
    
    // 错误处理
    stdout.on('error', (err) => {
      log.error('engine.eventloop', `Stdout error: ${err}`);
    });
  }
  
  /**
   * 解析一行文本为 EngineEvent
   * @returns null 表示该行不足以成帧（需等待下一行）
   */
  protected abstract parseEvent(line: string): EngineEvent | null;
  
  // ==================== 受保护钩子（子类可选覆盖）====================
  
  /** 
   * 前置条件校验（例如检查 CLI 是否存在、凭据是否配置）
   * 若校验失败则抛友好错误
   */
  protected validatePreconditions(): void {
    // 默认不做任何校验，子类根据需要覆盖
  }
  
  /** 
   * 获取子进程的 stdout 流（默认返回 child.stdout）
   * 某些协议可能需要从特殊位置读取（如 WebSocket 缓冲区）
   */
  protected getChildStdout(): StdioStream {
    return this.childProcess!.stdout!;
  }
  
  /** 
   * 发送初始化信号（可选）
   * 默认不实现，仅对需要显式初始化的引擎覆盖
   */
  protected sendInitSignal?(): Promise<void>;
  
  /** 
   * 发送到子进程 stdin 的辅助方法
   */
  protected sendToStdin(data: unknown): void {
    if (!this.childProcess?.stdin.writable) {
      throw new Error('Child process stdin not writable');
    }
    this.childProcess.stdin.write(JSON.stringify(data) + '\n');
  }
  
  // ==================== 事件注册与分发 ====================
  
  /** 订阅某类事件（支持多个回调）*/
  on(eventType: string, handler: EngineEventSink): void {
    if (!this.eventHandlers.has(eventType)) {
      this.eventHandlers.set(eventType, []);
    }
    this.eventHandlers.get(eventType)!.push(handler);
  }
  
  /** 取消订阅 */
  off(eventType: string, handler: EngineEventSink): void {
    const handlers = this.eventHandlers.get(eventType);
    if (handlers) {
      const idx = handlers.indexOf(handler);
      if (idx >= 0) handlers.splice(idx, 1);
    }
  }
  
  /** 分发事件到所有订阅者（同步调用）*/
  private dispatch(event: EngineEvent): void {
    const handlers = this.eventHandlers.get(event.type);
    if (handlers) {
      for (const handler of handlers) {
        try {
          handler(event);
        } catch (err) {
          log.error('engine.eventhandler', `Handler threw: ${err}`, err);
        }
      }
    }
    
    // 默认路由到外层 onEvent（兼容既有接口）
    this.onEvent(event);
  }
  
  // ==================== 清理辅助方法 ====================
  
  /** 
   * 清理子进程资源（供 dispose()/start() 失败路径复用）
   */
  private async cleanupProcess(): Promise<void> {
    if (this.childProcess) {
      this.childProcess.kill('SIGTERM');
      this.childProcess = undefined;
    }
  }
}
```

**🚧 关键卡点 1: 编译期检查**
```bash
# 运行类型检查确保无语法错误
npm run typecheck
# 预期：全仓通过，无 new errors

# 静态扫描 forbidden import
node scripts/check-imports.mjs src/main/engine/core/EngineAdapterBase.ts
# 预期：不得 import electron / renderer / mobile
```

---

#### Step 1.2: 迁移 DSH 适配器作为试点

**文件**: `src/main/engine/dsh/DshAdapter.ts`

**迁移策略：**
1. 保留原有完整代码作为 backup（重命名为 `DshAdapter.old.ts`）
2. 新建 `DshAdapter.new.ts` 继承自 `EngineAdapterBase`
3. 对比差异 → 逐步替换 → 跑单测验证 → 删除旧版

**最小化改动示例:**

```typescript
// src/main/engine/dsh/DshAdapter.ts

import type { EngineEvent, PermissionMode } from '@shared/types';
import { resolveDshCli } from './resolveDsh';
import { EngineAdapterBase } from '../core/EngineAdapterBase';

export class DshAdapter extends EngineAdapterBase {
  private dshSessionId = '';
  
  // === 只需实现两个抽象方法 ===
  
  protected async spawnInner(): Promise<string> {
    const cliPath = await resolveDshCli();
    const args = [
      '--mode', 'rpc-ui',
      '--cwd', this.cwd
    ];
    
    this.childProcess = this.createChildProcess(cliPath, args);
    
    // 监听启动就绪信号
    const readyEvent = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('DSH spawn timeout')), 30000);
      
      const checkInit = (event: EngineEvent) => {
        if (event.type === 'system.init') {
          clearTimeout(timeout);
          resolve(event.sessionId);
        }
      };
      
      this.on('system.init', checkInit);
    });
    
    this.dshSessionId = readyEvent;
    return this.dshSessionId;
  }
  
  protected parseEvent(line: string): EngineEvent | null {
    try {
      const msg = JSON.parse(line);
      
      switch (msg.type) {
        case 'turn/started':
          return { type: 'turn.started', turnId: msg.turnId };
        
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
          return {
            type: 'turn.ended',
            usage: this.buildUsageInfo(msg)
          };
        
        default:
          // 未知事件不阻塞流程
          return null;
      }
    } catch (err) {
      // JSON 解析失败 → 可能是多行碎片
      return null;
    }
  }
  
  // === 可选：覆盖钩子 ===
  
  protected override validatePreconditions(): void {
    // 检查 DSH CLI 是否存在
    try {
      require.resolve('dsh-cli');
    } catch {
      throw new Error('DSH CLI not found. Install with: npm install -g dsh-cli');
    }
  }
}
```

**🚧 关键卡点 2: 功能等价性验证**

```bash
# 1. 启动现有测试套件（对比新旧版本行为）
npx vitest run src/main/engine/dsh/DshAdapter.test.ts

# 2. 重点检查以下场景：
#    - 正常启动 → 收到 system.init
#    - prompt 派发 → 收到 turn.started/text.delta/result
#    - dispose 调用 → 进程优雅退出

# 3. 运行真实端对端测试（启动 DSH 会话并发送消息）
npm run dev
# 手动验证：新建 DSH 会话 → 提问 → 观察响应 → 关闭会话
```

**✔️ 验收标准：**
- [ ] `npm run typecheck` 全仓通过
- [ ] DSH 相关单测 **100% 通过率**（不比迁移前少）
- [ ] 新版本的 `dispose()` 在异常场景下也能正确回收资源
- [ ] 日志输出符合规范（无 sensitive 信息泄露）

---

#### Step 1.3: 逐个迁移其余适配器

**顺序建议**: Claude (NDJSON 协议最成熟) → Codex (RPC 复杂度高作压测) → Kimi/Opencode/OMP (填补覆盖率)

**每适配器的迁移 Checklist:**
```markdown
- [ ] 备份原文件 (`cp XAdapter.ts XAdapter.old.ts`)
- [ ] 新建 `XAdapter.new.ts` 继承 EngineAdapterBase
- [ ] 实现 `spawnInner()` + `parseEvent()`
- [ ] 识别可复用的 `protected hook`（如有）→ 写入基类
- [ ] 单测对照运行（old vs new）
- [ ] 修复差异点 → 回归测试
- [ ] 更新 `SessionManager.buildAdapter()` 工厂函数
- [ ] 删除 `.old.ts` 备份
- [ ] 提交 commit 信息注明 "Refactor: migrate X to EngineAdapterBase"
```

**🚧 关键卡点 3: 性能回归检测**

```bash
# 基准测试：比较启动耗时 / 事件处理延迟
node scripts/perf-baseline.mjs --engine claude

# 指标要求：
#   - 启动时间增加 ≤ 50ms
#   - 事件处理 P99 延迟不变
#   - 内存占用增量 ≤ 5MB
```

---

### ✔️ Phase 1 整体验收

| 指标 | 目标值 | 测量方式 |
|------|--------|----------|
| 适配器代码行数减少 | ≥15% | `wc -l src/main/engine/*/XAdapter.ts` |
| 重复代码片段消除 | ≥80% | `cloc --exclude-dir=__fixtures__` |
| 单测覆盖率 | 不低于当前 | `npm run test:coverage` |
| CI 通过率 | 100% | GitHub Actions |

---

## Phase 2: 双端复用加固

### 🎯 目标
消除移动端 / 桌面端之间的逻辑断裂，确保共享层代码被两端同时引用。

### ✅ 前置检查
- [ ] Phase 1 已完成并通过验收
- [ ] 移动端项目结构清晰（`mobile/src/` 与 `src/renderer/` 分离）

---

### 📝 执行步骤

#### Step 2.1: 添加编译期守卫

**文件**: `scripts/check-imports.mjs`

```javascript
#!/usr/bin/env node
/**
 * 静态扫描 TypeScript 文件的 import 语句，检测违规跨层依赖。
 * 
 * 规则：
 * 1. src/shared/* 不得 import electron / @renderer / @mobile
 * 2. src/renderer/* 不得 import mobile/ 下的模块
 * 3. mobile/src/* 不得 import renderer/ 下的模块（除非明确允许）
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const FORBIDDEN_MAP = {
  'src/shared': ['electron', '@renderer/', '@mobile/', 'src/renderer/', 'mobile/src/'],
  'src/renderer': ['mobile/src/'],
  'mobile/src': ['src/renderer/']
};

function scanFile(filePath, relativePath) {
  const content = readFileSync(filePath, 'utf-8');
  const imports = content.match(/import\s+.*?\s+from\s+['"]([^'"]+)['"]/g) || [];
  
  const violations = [];
  for (const imp of imports) {
    const match = imp.match(/from\s+['"]([^'"]+)['"]/);
    if (!match) continue;
    
    const importPath = match[1];
    const layer = getLayer(relativePath);
    
    if (FORBIDDEN_MAP[layer]?.some(forbidden => importPath.startsWith(forbidden))) {
      violations.push({
        file: relativePath,
        import: importPath,
        layer
      });
    }
  }
  
  return violations;
}

function getLayer(relativePath) {
  if (relativePath.startsWith('src/shared/')) return 'src/shared';
  if (relativePath.startsWith('src/renderer/')) return 'src/renderer';
  if (relativePath.startsWith('mobile/src/')) return 'mobile/src';
  return null;
}

function main() {
  const allViolations = [];
  
  function walk(dir) {
    const files = readdirSync(dir);
    for (const f of files) {
      const path = join(dir, f);
      const stat = require('fs').statSync(path);
      
      if (stat.isDirectory() && !f.includes('node_modules') && !f.includes('__fixtures__')) {
        walk(path);
      } else if (f.endsWith('.ts') || f.endsWith('.tsx')) {
        const relPath = path.slice(ROOT.length + 1);
        const violations = scanFile(path, relPath);
        allViolations.push(...violations);
      }
    }
  }
  
  console.log('🔍 Scanning for forbidden imports...');
  walk(join(ROOT, 'src'));
  
  if (allViolations.length > 0) {
    console.error(`\n❌ Found ${allViolations.length} forbidden imports:\n`);
    for (const v of allViolations) {
      console.error(`  ${v.file}: ${v.import} (${v.layer})`);
    }
    process.exit(1);
  }
  
  console.log('✅ No forbidden imports detected.');
}

main();
```

**使用方法：**
```bash
# 添加到 package.json 脚本
{
  "scripts": {
    "check:imports": "node scripts/check-imports.mjs"
  }
}

# 运行检测
npm run check:imports

# 或集成到 pre-commit hook
git add .
npm run check:imports  # 失败则阻止 commit
```

---

#### Step 2.2: 修复发现的断裂点

**典型案例：RaceResume 逻辑分裂**

**问题代码：**
```typescript
// ❌ 桌面端 src/renderer/src/.../RaceStatusPill.tsx
const canResume = race.interrupted && !raceTerminalNeedsAttention(race);

// ❌ 移动端 mobile/src/.../MobileRaceCard.tsx  
const canResume = !race.interrupted && race.stage !== 'done'; // 不同逻辑！
```

**修复步骤：**
1. 在 `src/shared/race.ts` 末尾追加函数（复用已有的 `raceResumeDirectly`）
2. 两端分别导入该函数（禁止手写逻辑）
3. 运行 `npm run check:imports` 确认无循环依赖

```typescript
// ✅ src/shared/race.ts (追加)

/**
 * 双端共用的「能否一键继续」判据 — 单一真源，禁止各自手写。
 * 详见 src/shared/race.ts 中 raceResumeDirectly 的定义。
 */
export function canResumeRace(g: RaceGroup): boolean {
  return raceResumeDirectly(g as any);
}
```

```tsx
// ✅ 桌面端
import { canResumeRace } from '@shared/race';
// ...
const canResume = canResumeRace(raceGroup);

// ✅ 移动端  
import { canResumeRace } from '@shared/race';
// ...
const canResume = canResumeRace(remoteRaceGroup);
```

---

#### Step 2.3: 构建时集成守卫

**修改**: `mobile/vite.config.ts`

```typescript
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, '../src/shared'),
      // ✅ 确保共享层能被移动端编译期引用
    }
  },
  server: {
    fs: {
      allow: ['../../src/shared']  // Vite 热重载时允许访问 shared
    }
  }
});
```

**修改**: `.git/hooks/pre-commit` (若有)

```bash
#!/bin/bash
npm run check:imports
if [ $? -ne 0 ]; then
  echo "❌ Forbidden imports detected. Please fix before committing."
  exit 1
fi
```

---

### ✔️ Phase 2 验收标准

| 指标 | 目标值 |
|------|--------|
| 禁止 import 检测通过率 | 100% |
| 共享层单元测试数 | ≥50 条 |
| 双端行为一致性审计 | 0 差异 |

---

## Phase 3: ToolServiceBase 重构

### 🎯 目标
消除 BrowserService / ComputerService 之间 80% 重复代码。

### 🚧 关键卡点设计

**阶段门控**:
1. 抽取 `ApprovalScheduler` → 独立模块
2. 抽取 `SessionBucket` → 会话隔离桶
3. 抽取 MCP 生成逻辑 → 统一模板引擎
4. 浏览器 / 电脑服务分别继承 → 实现平台钩子

**验收**: 单测覆盖率 ≥85%，代码重复度降至 <20%

---

## Phase 4: 赛马模块解耦

### 🎯 目标
将 RaceOrchestrator 从 1871 行拆分为 6 个专注子模块。

### 📝 关键执行步骤

#### Step 4.1: 提取 RaceAuditParser

**文件**: `src/main/race/RaceAuditParser.ts`

```typescript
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
          actionable: match[1] === ' ',
          summary: match[2],
          details: match[3]
        });
      }
    }
    
    return issues;
  }
}
```

**单测**: `src/main/race/RaceAuditParser.test.ts`
- 覆盖典型审计员回复格式
- 边界案例：无 VERDICT 行 / 乱码 / 超长文本

---

### ✔️ Phase 4 验收

- [ ] `RaceOrchestrator.ts` 行数降至 ≤1000 行
- [ ] 各子模块独立单测覆盖率 ≥80%
- [ ] 集成测试通过（全链路赛马流程）

---

## Phase 5: AI 工作流门禁

### 🎯 目标
建立本地开发门禁体系，防止 AI 开发时代引入隐蔽 regression。

### 📝 执行步骤

#### Step 5.1: 安装 pre-commit 钩子

**文件**: `.git/hooks/pre-commit`

```bash
#!/bin/bash
set -e

echo "🔒 Running pre-commit checks..."

# 1. scope-guard 声明检查
node scripts/scope-guard.mjs --init || exit 1

# 2. 秒级 lint 检查
npm run lint || exit 1

# 3. 类型检查（阻塞提交）
npm run typecheck || exit 1

echo "✅ All pre-commit checks passed."
```

**权限设置：**
```bash
chmod +x .git/hooks/pre-commit
```

---

#### Step 5.2: 配置测试分级执行策略

**文件**: `scripts/test-policy.mjs`

```javascript
/**
 * 测试执行分级策略：
 * - Dev 态：--changed (仅跑受影响用例)
 * - CI Static: scope:check + typecheck
 * - CI Behavior: packGate.smoke.test.ts (秒级回归)
 * - Release Only: npm test (全量，需人工确认)
 */

import { execSync } from 'node:child_process';

const mode = process.env.TEST_MODE || 'dev';

switch (mode) {
  case 'dev':
    execSync('npx vitest run --changed', { stdio: 'inherit' });
    break;
  
  case 'ci-static':
    execSync('npm run scope:check', { stdio: 'inherit' });
    execSync('npm run typecheck', { stdio: 'inherit' });
    break;
  
  case 'ci-behavior':
    execSync('npx vitest run test/packGate.smoke.test.ts', { stdio: 'inherit' });
    break;
  
  case 'full':
    console.log('⚠️  Full test suite requires manual confirmation.');
    if (!process.env.CONFIRM_FULL_TEST) {
      process.exit(1);
    }
    execSync('npm test', { stdio: 'inherit' });
    break;
  
  default:
    console.error(`Unknown TEST_MODE: ${mode}`);
    process.exit(1);
}
```

**CI 配置**: `.github/workflows/ci.yml`

```yaml
jobs:
  static:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run check:ci:static
  
  behavior:
    runs-on: ubuntu-latest
    steps:
      - run: npm run check:ci:behavior
  
  full-test:
    runs-on: ubuntu-latest
    if: startsWith(github.ref, 'refs/tags/')
    steps:
      - run: npm run test:full
```

---

### ✔️ Phase 5 验收

| 指标 | 目标值 |
|------|--------|
| pre-commit 拦截次数 / 周 | ≥2 (证明有效) |
| CI 通过率 | ≥95% |
| 回归 bug 发现周期 | ≤1 小时（从 commit 到 CI 告警） |

---

## 附录：AI 开发指令模板

### 任务描述模板

```markdown
# 任务：Phase 1 - 迁移 OMP 适配器至 EngineAdapterBase

## 背景
- 当前 OmpAdapter.ts 有 XXX 行代码
- 其中 YYY 行与 DshAdapter/ClaudeAdapter 重复

## 执行步骤
1. 备份原版：cp OmpAdapter.ts OmpAdapter.old.ts
2. 新建 OmpAdapter.new.ts 继承 EngineAdapterBase
3. 实现 spawnInner() -> 解析 OMP RPC 协议
4. 实现 parseEvent() -> 映射为 EngineEvent
5. 运行单测：npx vitest run src/main/engine/omp/OmpAdapter.test.ts
6. 对比 old vs new 的行为差异
7. 修复差异后删除 old 文件

## 关键卡点
- [ ] TypeCheck 全仓通过
- [ ] 单测通过率 ≥95% (不低于旧版)
- [ ] 启动耗时增加 ≤50ms
- [ ] dispose() 在异常场景下正确回收

## 验收标准
commit message 需包含 "Refactor: migrate OMP to EngineAdapterBase"
```

---

## 附录：常见问题排查

### Q1: EngineAdapterBase 子类 parseEvent() 返回 null 过多
**A**: 检查缓冲逻辑是否正确处理了多行帧；按同类实现

### Q2: 双端引用 shared 时报错 "Module not found"
**A**: 检查 vite.config.ts alias 配置是否正确；运行 `npm run check:imports` 验证

### Q3: ToolServiceBase 审批卡在 UI 层不弹出
**A**: 确认 IPC 通道是否接线；检查 ApprovalScheduler.request() 的 Promise resolve

---

**最后提醒**: 每阶段完成后务必运行 `npm run scope:check` 确保改动范围符合声明。
