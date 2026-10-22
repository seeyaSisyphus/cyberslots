## Phase 8: 双端复用加固专项卡点

### 🚧 卡点 8.1: shared 层禁止平台特定导入的静态守卫

#### ❌ 错误示例：共享域中混入桌面端依赖

```typescript
// ❌ WRONG: src/shared/race.ts 直接 import electron
import { app } from 'electron'; // ❌ 编译期在移动端失败

export function getRaceDataPath(): string {
  return app.getPath('userData') + '/races.json'; // ❌ mobile/src 无此 API
}
```

**问题诊断:**
- `src/shared/*` 必须能被两端同时编译引用
- 桌面端特有的 API（如 `app.getPath()`）会破坏移动端构建链
- 运行时错误：手机端加载 shared 模块时因 missing export 崩溃

---

#### ✅ 正确实现：抽象接口 + 注入模式

```typescript
// ✅ CORRECT: src/shared/race.ts
export interface RaceStorageApi {
  getDataPath(): string;
  writeFile(path: string, data: unknown): Promise<void>;
  readFile<T>(path: string): Promise<T>;
}

/** 
 * 纯逻辑函数 —— 不依赖任何平台具体实现
 * 调用方负责传入正确的 API 实例
 */
export async function loadRaceHistory(
  api: RaceStorageApi
): Promise<RaceGroup[]> {
  const path = api.getDataPath();
  
  try {
    const content = await api.readFile<string[]>(path);
    return content.map(parseRaceGroup);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return []; // 首次使用
    }
    throw err;
  }
}

// ========== 桌面端实现 ==========
// src/renderer/src/storageAdapters/electronStorage.ts
import { app } from 'electron';
import type { RaceStorageApi } from '@shared/race';
import { readFileSync, writeFileSync } from 'node:fs';

export const electronStorageApi: RaceStorageApi = {
  getDataPath: () => app.getPath('userData') + '/races.json',
  
  writeFile: async (path, data) => {
    writeFileSync(path, JSON.stringify(data, null, 2));
  },
  
  readFile: async <T>(path: string): Promise<T> => {
    const content = readFileSync(path, 'utf-8');
    return JSON.parse(content) as T;
  }
};

// ========== 移动端实现 ==========
// mobile/src/storageAdapters/reactNativeStorage.ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { RaceStorageApi } from '@shared/race';

const RACE_STORAGE_KEY = '@cyberslots:races';

export const reactNativeStorageApi: RaceStorageApi = {
  getDataPath: () => RACE_STORAGE_KEY, // 虚拟路径
  
  writeFile: async (_, data) => {
    await AsyncStorage.setItem(RACE_STORAGE_KEY, JSON.stringify(data));
  },
  
  readFile: async <T>(): Promise<T> => {
    const raw = await AsyncStorage.getItem(RACE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : [] as T;
  }
};

// ========== 消费方统一调用 ==========
// src/renderer/src/.../RaceList.tsx
import { loadRaceHistory } from '@shared/race';
import { electronStorageApi } from '../storageAdapters/electronStorage';

async function useRaceList() {
  const races = await loadRaceHistory(electronStorageApi);
  // ...
}

// mobile/src/screens/RaceListScreen.tsx
import { loadRaceHistory } from '@shared/race';
import { reactNativeStorageApi } from '../storageAdapters/reactNativeStorage';

async function useRaceList() {
  const races = await loadRaceHistory(reactNativeStorageApi);
  // ...
}
```

**🔍 检查项：**
- [ ] `src/shared/*` 是否 import `electron` / `@renderer` / `mobile`？→ **严格禁止**
- [ ] 平台特定 API 是否定义为接口？→ 应抽象为 contract
- [ ] UI 层是否分别实现接口？→ 应拆分为 `*Storage.ts`
- [ ] 消费方是否通过 DI 注入 API？→ 禁止 direct import

---

#### 🛡️ 静态守卫脚本：scripts/check-shared-imports.mjs

```javascript
#!/usr/bin/env node
/**
 * 强制守卫：扫描 src/shared/* 下的所有 TypeScript 文件
 * 检测 forbidden imports 并拒绝提交
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const FORBIDDEN_PATTERNS = [
  /\bimport\s+.*?\bfrom\s+['"]electron['"]/g,
  /\bimport\s+.*?\bfrom\s+['"]@renderer\/['"]/g,
  /\bimport\s+.*?\bfrom\s+['"]mobile\/['"]/g,
  /\bfrom\s+['"]\.\/renderer\/['"]/g,
];

function scanSharedDir() {
  const sharedDir = join(__dirname, '..', 'src', 'shared');
  const violations = [];
  
  function walk(dir) {
    const files = readdirSync(dir);
    
    for (const f of files) {
      const path = join(dir, f);
      const stat = require('fs').statSync(path);
      
      if (stat.isDirectory()) {
        if (!f.includes('node_modules') && !f.includes('__fixtures__')) {
          walk(path);
        }
      } else if (f.endsWith('.ts') || f.endsWith('.tsx')) {
        const content = readFileSync(path, 'utf-8');
        
        FORBIDDEN_PATTERNS.forEach((regex, idx) => {
          let match;
          while ((match = regex.exec(content)) !== null) {
            violations.push({
              file: path.slice(__dirname.length + 1),
              line: content.slice(0, match.index).split('\n').length,
              pattern: FORBIDDEN_PATTERNS[idx].source,
              matchedText: match[0]
            });
          }
        });
      }
    }
  }
  
  walk(sharedDir);
  
  if (violations.length > 0) {
    console.error(`\n❌ Forbidden imports found in src/shared:\n`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}`);
      console.error(`    → ${v.matchedText}`);
    }
    process.exit(1);
  }
  
  console.log('✅ No forbidden imports in src/shared/*');
}

scanSharedDir();
```

**使用方法：**
```bash
# 添加到 pre-commit hook
echo "npm run check-shared-imports" >> .git/hooks/pre-commit

# 手动运行
npm run check-shared-imports
```

---

### 🚧 卡点 8.2: 双端行为一致性的运行时校验

#### ❌ 错误示例：手写两套判据导致逻辑分裂

```typescript
// ❌ WRONG: 桌面端和移动端各自实现 canResumeRace

// desktop/src/renderer/src/components/RaceStatusPill.tsx
const canResume = race.interrupted && race.stage !== 'done';

// mobile/src/screens/MobileRaceCard.tsx
const canResume = race.active && !race.finished; // ❌ 不同语义！
```

**问题诊断:**
- 同一场赛马两端显示相反状态（桌面能继续 vs 手机不能）
- 修复一处时需同步修改另一处 → 容易遗漏
- 新增阶段（如 repairing）需改动多处 → 维护成本高

---

#### ✅ 正确实现：shared 层提供单一真源

```typescript
// ✅ CORRECT: src/shared/race.ts (追加函数)
export function canResumeRace(g: RaceOutcomeLike & { interrupted?: boolean }): boolean {
  // 终局判定：已完成或配置态不可恢复
  if (g.stage === 'done' || g.stage === 'config') {
    return false;
  }
  
  // 被应用重启/回合异常打断 → 可一键继续
  if (g.interrupted === true) {
    // 排除「需要人工决策」的情况（修复预算耗尽未交付）
    if (raceTerminalNeedsAttention(g)) {
      return false;
    }
    return true;
  }
  
  // 其他情况不可恢复
  return false;
}

/**
 * 辅助函数：终局是否需要人工介入
 * 复用已有的 raceOutcome 判断逻辑
 */
function raceTerminalNeedsAttention(g: RaceOutcomeLike): boolean {
  const outcome = raceOutcome(g);
  return outcome === 'undelivered'; // 修复预算耗尽
}
```

**消费方统一调用：**

```typescript
// desktop/src/renderer/src/components/RaceStatusPill.tsx
import { canResumeRace } from '@shared/race';

function RaceStatusPill({ race }: { race: RaceGroup }) {
  const canResume = canResumeRace(race);
  
  return (
    <Button 
      disabled={!canResume}
      onClick={() => resumeRace(race.id)}
    >
      {canResume ? '继续' : '等待'}
    </Button>
  );
}

// mobile/src/screens/MobileRaceCard.tsx
import { canResumeRace } from '@shared/race';

function MobileRaceCard({ race }: { race: RemoteRaceGroup }) {
  const canResume = canResumeRace(race);
  
  return (
    <ActionSheetItem
      disabled={!canResume}
      onPress={() => resumeRace(race.id)}
    >
      {canResume ? '继续' : '等待'}
    </ActionSheetItem>
  );
}
```

**🔍 检查项：**
- [ ] 是否存在多处同名判据函数？→ 应合并至 shared
- [ ] 是否直接 `import @shared/race`？→ 禁止 inline 逻辑
- [ ] 判据函数参数是否为最小结构体？→ 避免传递整个 RaceGroup

---

#### 🧪 自动化校验脚本：scripts/verify-parity.mjs

```javascript
#!/usr/bin/env node
/**
 * 自动扫描双端代码中的重复逻辑
 * 发现相同函数名但不同实现时发出警告
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';

const EXCLUDE_DIRS = ['node_modules', '__fixtures__', '.git'];
const DUPLICATE_FUNCTIONS_TO_CHECK = [
  'canResumeRace',
  'raceIsActive',
  'raceAwaitingDecision',
  'preJudgeFailed'
];

function extractFunctionNames(filePath) {
  const content = readFileSync(filePath, 'utf-8');
  try {
    const ast = parse(content, { sourceType: 'module' });
    const functions = new Set();
    
    ast.body.forEach(node => {
      if (node.type === 'ExportNamedDeclaration' && 
          node.declaration?.type === 'FunctionDeclaration') {
        functions.add(node.declaration.id.name);
      }
    });
    
    return functions;
  } catch (err) {
    return new Set(); // 解析失败跳过
  }
}

function main() {
  const desktopDir = join(__dirname, '..', 'src', 'renderer', 'src');
  const mobileDir = join(__dirname, '..', 'mobile', 'src');
  
  const desktopFuncs = scanFunctions(desktopDir);
  const mobileFuncs = scanFunctions(mobileDir);
  
  const duplicates = DUPLICATE_FUNCTIONS_TO_CHECK.filter(fn => 
    desktopFuncs.has(fn) && mobileFuncs.has(fn)
  );
  
  if (duplicates.length > 0) {
    console.warn(`\n⚠️  Found duplicate functions that should be in @shared:\n`);
    for (const fn of duplicates) {
      console.warn(`  - ${fn}`);
      console.warn(`    → desktop: ${desktopFuncs.get(fn)}`);
      console.warn(`    → mobile:  ${mobileFuncs.get(fn)}`);
      console.warn(`    → FIX: Move to src/shared/ and import in both ends\n`);
    }
    
    process.exit(1);
  }
  
  console.log('✅ No duplicate functions detected in double-end code.');
}

main();
```

---

### 🚧 卡点 8.3: 远程投影与本地数据的字段一致性守卫

#### ❌ 错误示例：移动端缺字段导致 crash

```typescript
// ❌ WRONG: remote projection omits required fields

// src/main/remote/raceProjection.ts
export function toRemoteRaceGroup(race: RaceGroup): RemoteRaceGroup {
  return {
    id: race.id,
    stage: race.stage,
    // ❌ 缺少 interrupted 字段 → mobile 端访问时报 undefined
    parentSessionId: race.parentSessionId
  };
}
```

**问题诊断:**
- 移动端按 `RaceOutcomeLike` 类型读取 `interrupted` 字段 → undefined
- 判据函数无法正确处理缺失字段 → 逻辑错误
- 重启后数据丢失（因为没落盘）

---

#### ✅ 正确实现：完整投影 + 可选字段标记

```typescript
// ✅ CORRECT: 遵循最小完备集原则
export function toRemoteRaceGroup(race: RaceGroup): RemoteRaceGroup {
  return {
    // 必需字段（所有场景都有的）
    id: race.id,
    stage: race.stage,
    parentSessionId: race.parentSessionId,
    interrupted: race.interrupted ?? false, // ⚠️ 默认值兜底
    
    // 条件字段（可能不存在）
    preJudgeRecommendation: race.preJudgeRecommendation || null,
    adopt: race.adopt || null,
    repairRound: race.repairRound ?? undefined,
    
    // 显式标记缺失字段（而非省略）
    auditOverridden: race.auditOverridden ?? false,
    delivered: race.artifacts.delivered ?? false
  };
}

// 反序列化也需处理缺失字段
export function fromRemoteRaceGroup(data: Partial<RemoteRaceGroup>): RaceGroup {
  return {
    id: data.id!,
    stage: data.stage!,
    interrupted: data.interrupted ?? false, // ⚠️  fallback 安全值
    // ...
  };
}
```

**🔍 检查项：**
- [ ] 投影函数是否覆盖所有必需字段？
- [ ] 可选字段是否用 `??` 提供默认值？
- [ ] 反序列化是否处理缺失字段？
- [ ] 是否添加了 TypeScript 类型守卫检查？

---

## Phase 9: ComputerUse 模块专项卡点

### 🚧 卡点 9.1: ComputerService 会话独占锁的 TTL 机制

#### ❌ 错误示例：死锁永不释放

```typescript
// ❌ WRONG: 无 TTL 的会话独占锁
class ComputerService {
  private ownerSessionId: string | undefined;
  
  async handleWrite(sessionId: string, action: WriteAction) {
    // ❌ 若 owner  crashed 则永远无法恢复
    if (this.ownerSessionId && this.ownerSessionId !== sessionId) {
      throw new Error('Desktop already locked');
    }
    
    this.ownerSessionId = sessionId;
    await execute(action);
  }
}
```

**问题诊断:**
- 会话关闭时忘记释放锁 → 其他会话永久无法写
- 用户崩溃/网络中断导致 owner 失联
- 无超时机制防止资源浪费

---

#### ✅ 正确实现：TTL + 主动释放 + 空闲检测

```typescript
// ✅ CORRECT: 三级防护机制
class ComputerService {
  private ownerSessionId: string | undefined;
  private ownerLastActionAt = 0;
  private readonly OWNER_IDLE_TTL_MS = 10 * 60 * 1000; // 10 分钟
  private readonly OWNER_GRACE_PERIOD_MS = 5 * 1000; // 宽限期
  
  private idleTimer?: NodeJS.Timeout;
  
  async handleWrite(
    sessionId: string, 
    action: WriteAction
  ): Promise<ApprovedAction> {
    // 第 1 级：空闲检测 → 自动释放
    if (this.ownerSessionId && 
        Date.now() - this.ownerLastActionAt > this.OWNER_IDLE_TTL_MS) {
      log.warn('computer.lock', 'Idle timeout releasing owner');
      this.releaseOwner('idle_timeout');
    }
    
    // 第 2 级：竞争检查 → 给出友好提示
    if (this.ownerSessionId && this.ownerSessionId !== sessionId) {
      const remainingMs = 
        this.OWNER_IDLE_TTL_MS - (Date.now() - this.ownerLastActionAt);
      
      if (remainingMs > this.OWNER_GRACE_PERIOD_MS) {
        throw new Error(
          `Desktop already locked by ${this.ownerSessionId}. ` +
          `Estimated release: ${(remainingMs / 60000).toFixed(1)}min`
        );
      }
      
      // 宽限期内允许抢占（假设原 owner 已 dead）
      this.releaseOwner('grace_period_exceeded');
    }
    
    // 获取锁
    this.ownerSessionId = sessionId;
    this.ownerLastActionAt = Date.now();
    
    // 重置空闲 timer
    this.resetIdleTimer();
    
    try {
      return await executeAction(action);
    } finally {
      // 可选：回合结束时主动释放
      // this.releaseOwnerForSession(sessionId, 'turn_complete');
    }
  }
  
  /**
   * 重置空闲定时器
   */
  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    
    this.idleTimer = setTimeout(() => {
      if (this.ownerSessionId) {
        this.releaseOwner('idle_timeout');
      }
    }, this.OWNER_IDLE_TTL_MS);
  }
  
  /**
   * 显式释放锁（ caller 主动调用）
   */
  releaseOwner(reason: string): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    
    log.debug('computer.lock', `Lock released: ${reason}`);
    this.ownerSessionId = undefined;
  }
  
  /**
   * 回合结束时的主动释放
   */
  releaseOwnerForSession(sessionId: string, reason: string): void {
    if (this.ownerSessionId === sessionId) {
      this.releaseOwner(reason);
    }
  }
}
```

**🔍 检查项：**
- [ ] 是否有 OWNER_IDLE_TTL_MS 定义？
- [ ] 空闲检测是否在每次 write 前触发？
- [ ] 宽限期内是否给出友好提示（含预计时间）？
- [ ] 是否有 idleTimer 自动清理机制？

---

### 🚧 卡点 9.2: 写动作后的屏幕变化验证

#### ❌ 错误示例：忽略执行结果反馈

```typescript
// ❌ WRONG: 不验证 screen diff
async handleWrite(action: ClickAction) {
  await clickAt(action.x, action.y);
  // ❌ 不知道是否真的点击成功
}
```

**问题诊断:**
- 坐标偏差/窗口漂移导致误操作
- UI 未响应时无法区分「发了命令」vs「生效了」
- AI 调试困难（日志看不出实际效果）

---

#### ✅ 正确实现：前后截图对比验证

```typescript
// ✅ CORRECT: 基于 screenDiff 的自动化验证
class ComputerService {
  private lastScreenshotBefore?: Uint8Array;
  
  async handleWrite(action: WriteAction): Promise<VerifiedAction> {
    // 1. 记录前置截图
    const beforeShot = await this.captureScreen();
    this.lastScreenshotBefore = beforeShot;
    
    // 2. 执行动作
    const result = await executeAction(action);
    
    // 3. 捕获后置截图
    await sleep(300); // 给 UI 反应时间
    const afterShot = await this.captureScreen();
    
    // 4. 计算差异百分比
    const diffPercent = computeDiffPercent(beforeShot, afterShot);
    
    // 5. 阈值判定（低于 5% 视为无效操作）
    if (diffPercent < 0.05) {
      log.warn('computer.verify', `Low change detected: ${diffPercent}%`, {
        action: action.type,
        coordinates: { x: action.x, y: action.y }
      });
      
      // 返回预警信息供 AI 重试
      return {
        success: false,
        verified: false,
        diffPercent,
        before: encodeBase64(beforeShot),
        after: encodeBase64(afterShot)
      };
    }
    
    return {
      success: true,
      verified: true,
      diffPercent,
      message: 'Action verified with high confidence'
    };
  }
  
  private async captureScreen(): Promise<Uint8Array> {
    // 调用 platform-specific screenshot API
    return platform.screenshotToBitmap();
  }
}

// 辅助函数：两图比较
function computeDiffPercent(img1: Uint8Array, img2: Uint8Array): number {
  const pixels1 = decodePixels(img1);
  const pixels2 = decodePixels(img2);
  
  let diffCount = 0;
  const totalPixels = pixels1.length;
  
  for (let i = 0; i < totalPixels; i++) {
    if (pixels1[i] !== pixels2[i]) {
      diffCount++;
    }
  }
  
  return diffCount / totalPixels;
}
```

**🔍 检查项：**
- [ ] 是否有 before/after 截图对比？
- [ ] 是否设置合理的等待时间（300ms）？
- [ ] 差异百分比阈值是否可配置？
- [ ] 低置信度操作是否返回详细 debug 信息？

---

### 🚧 卡点 9.3: lock 屏状态下的强制拒绝逻辑

#### ❌ 错误示例：未检查系统锁屏状态

```typescript
// ❌ WRONG: 锁屏下仍可调用 write 动作
async handleWrite(action: WriteAction) {
  // ❌ 忽略了 lockResolver 注入
  await executeAction(action);
}
```

**问题诊断:**
- 锁屏期间用户不希望被控制
- security risk：恶意 agent 趁用户离开时操作
- 与 BrowserService 的安全策略不一致

---

#### ✅ 正确实现：多层安全门禁

```typescript
// ✅ CORRECT: 锁屏硬拒 + 分级授权
class ComputerService {
  private lockResolver?: (() => boolean);
  
  setLockResolver(resolver: () => boolean): void {
    this.lockResolver = resolver; // SessionManager 注入
  }
  
  async handleWrite(action: WriteAction): Promise<ApprovedAction> {
    // 第 1 层：锁屏硬拒（最高优先级）
    if (await this.isSystemLocked()) {
      throw new LockedError(
        'Computer use is unavailable while system is locked. ' +
        'Please unlock your screen first.'
      );
    }
    
    // 第 2 层：会话独占锁（见卡点 9.1）
    await this.acquireWriteLock();
    
    // 第 3 层：审批门禁（read/write/danger 分级）
    const approved = await this.approveAction(action);
    if (!approved) {
      throw new ApprovalDeniedError();
    }
    
    // 执行动作
    return await executeAction(action);
  }
  
  private async isSystemLocked(): Promise<boolean> {
    if (!this.lockResolver) {
      // 未注入 resolver → 保守拒绝
      log.warn('computer.lock', 'No lock resolver registered, refusing all writes');
      return true;
    }
    
    return this.lockResolver();
  }
}

// SessionManager 注入 lockResolver
class SessionManager {
  private computerService = new ComputerService();
  
  setupComputerIntegration(): void {
    this.computerService.setLockResolver(async () => {
      // 调用平台 API 检查锁屏状态
      return await platform.isSystemLocked();
    });
    
    this.computerService.setActionTap((envelope) => {
      // 远程控制旁路：同步广播到 remote service
      this.remoteService.broadcastComputerAction(envelope);
    });
  }
}
```

**🔍 检查项：**
- [ ] 是否有独立的 lockResolver 注入机制？
- [ ] 锁屏状态下是否强制拒绝（非仅警告）？
- [ ] 未注入 resolver 时是否保守拒绝？
- [ ] 是否与 BrowserService 的 lock 策略一致？

---

### 🚧 卡点 9.4: CDP 接管 Electron 应用的 DOM 级控制

#### ❌ 错误示例：降级为坐标点击失去精度

```typescript
// ❌ WRONG: Electron 无 CDP 时用模拟点击
async clickElement(selector: string) {
  // ❌ 退化为坐标 → 精度差且易受布局影响
  const rect = await querySelectorBounds(selector);
  clickAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
}
```

**问题诊断:**
- 坐标点击无法识别动态元素（loading/动画中失效）
- 多窗口切换时坐标映射错乱
- 无法模拟真实交互（focus/hover/dispatchEvent）

---

#### ✅ 正确实现：CDP 自动注册 + DOM 级操作

```typescript
// ✅ CORRECT: Electron 应用优先走 CDP 接管
class ComputerService {
  private attachedElectronApps = new Map<number, WebContents>();
  
  async launchElectronAppWithCdp(appPath: string): Promise<number> {
    // 启动时附加 --remote-debugging-port
    const port = await findFreePort();
    
    const child = spawn(appPath, [
      '--remote-debugging-port=' + port,
      '--allow-running-in-background'
    ]);
    
    // 等待调试端口就绪
    await waitForDevtools(port, { timeout: 10000 });
    
    // 注册到 BrowserService（复用其 CDP 桥接）
    const browserService = getBrowserService();
    const result = await browserService.attachCdpApp({
      pid: child.pid,
      port,
      autoAttach: true
    });
    
    if (!result.ok) {
      throw new Error(`Failed to attach CDP: ${result.error}`);
    }
    
    this.attachedElectronApps.set(child.pid, child);
    return child.pid;
  }
  
  async clickElementWebContents(webContents: WebContents, selector: string): Promise<void> {
    // 通过 BrowserService 的 CDP 通道定位元素并点击
    await browserService.domClick(webContents, selector);
    
    // 验证 DOM 变更（而非屏幕变化）
    const newState = await webContents.executeJavaScript(
      `document.activeElement.tagName`
    );
    
    log.info('computer.dom', `Clicked element, now focused: ${newState}`);
  }
}

// 辅助函数：CDP 自动探测并注册
async function waitForDevtools(port: number, opts?: { timeout?: number }): Promise<void> {
  const start = Date.now();
  const timeout = opts?.timeout || 10000;
  
  while (Date.now() - start < timeout) {
    try {
      const res = await fetch(`http://localhost:${port}/json/version`);
      if (res.ok) return; // 就绪
    } catch {}
    
    await sleep(250);
  }
  
  throw new Error(`Devtools not ready after ${timeout}ms`);
}
```

**🔍 检查项：**
- [ ] Electron 启动时是否追加 `--remote-debugging-port`？
- [ ] 是否委托 BrowserService 的 attachCdpApp 机制？
- [ ] DOM 操作是否通过 CDP 而非坐标模拟？
- [ ] 是否有自动探测端口就绪的逻辑？

---

## 附录：AI 开发双端复用 & ComputerUse 指令模板

```markdown
# 任务：修复双端 canResumeRace 逻辑不一致问题

## 背景
桌面端和移动端对「能否一键继续」的判断逻辑不同，导致同一场赛马两端状态相反。

## 执行步骤

### Step 1: 在 shared 层定义唯一真源
- 文件：`src/shared/race.ts`
- 追加函数 `canResumeRace()` 实现标准判据
- 确保逻辑覆盖所有边界 case（interrupted/terminal needs attention）

### Step 2: 删除桌面端旧实现
- 搜索 `desktop/src/**/*.tsx` 查找手写 `canResume` 逻辑
- 替换为 `import { canResumeRace } from '@shared/race'`

### Step 3: 删除移动端旧实现
- 搜索 `mobile/src/**/*.tsx` 查找手写 `canResume` 逻辑
- 统一改为消费 shared 函数

### Step 4: 添加静态守卫
- 运行 `npm run check-shared-imports` 确保无违规 import
- 运行 `npm run verify-parity` 确认无重复函数定义

## 关键卡点检查清单

✅ shared 层:
  - [ ] canResumeRace 是否定义在 src/shared/race.ts？
  - [ ] 两端是否都 import @shared/race？
  - [ ] 有无遗留的手写逻辑？

✅ 静态守卫:
  - [ ] check-shared-imports 全仓通过？
  - [ ] verify-parity 报告无 warning？

## 验收标准

- [ ] 桌面端和移动端状态完全一致
- [ ] 新增阶段时只需改 shared/race.ts 一处
- [ ] CI 构建无 errors
```

---

本补充指南应与主文档配合使用，特别针对双端复用和 ComputerUse 模块的复杂场景提供细粒度卡点设计。
