/**
 * Phase X: 彻底移除远程层的侵入性业务逻辑
 * 
 * 这是本次架构调整的**关键缺失环节**！
 * 
 * 当前状态（只做了 Phase 1a）:
 * ❌ RpcHandler 仍有 4700+ 行混杂着 send/queue/settings 等业务逻辑
 * ❌ main/index.ts 仍有 14 处 remote?.push() / remote?.ingest() 调用
 * ❌ RemoteService 仍混合了连接管理、事件投影、业务编排
 * 
 * 正确状态应该是:
 * ✅ RpcHandler 只有参数校验 + service 调用 + 结果投影 (300 行)
 * ✅ PromptCommandService / SettingsCommandService 在 app 层
 * ✅ RemoteService 只保留 relay connection, rate limit, device registry
 */

const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const PHASE_X_ROOT = path.join(ROOT, 'scripts', 'phase-x');

// Create directory structure
const directories = [
  PHASE_X_ROOT,
  path.join(PHASE_X_ROOT, 'tasks'),
  path.join(PHASE_X_ROOT, 'checklist'),
];

directories.forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

// Task checklist
const tasks = {
  'X1-rpc-handler-extraction': {
    name: 'RpcHandler 抽取纯传输适配层',
    status: 'pending',
    estimate: '3d',
    priority: 'critical',
    steps: [
      '识别所有业务逻辑方法：session.send, settings.update, queue.enqueueRemote, steerQueued',
      '将 prompt.* 移到 PromptCommandService',
      '将 settings.* 移到 SettingsCommandService',  
      '将 queue.* 移到 QueueService',
      'RpcHandler 只剩 wrapper: validate → call service → project result',
      '目标行数：4700 → 1000',
    ],
  },
  'X2-main-index-simplification': {
    name: 'main/index.ts 删除所有 remote?.调用',
    status: 'pending',
    estimate: '0.5d',
    priority: 'high',
    steps: [
      '删除 race.setRemoteEmitter((raceId, event) => remote?.push(...))',
      '删除 sessions.setEngineEventTap(markNotifTap)',
      '删除 browser/computer.setActionTap(toolTap)',
      '删除 notificationCenter().setOnChanged((items) => remote?.handleNotificationsChanged(items))',
      '删除 sessions.onMetasChanged(() => remote?.scheduleListChanged())',
      '改用 composition 注入的服务订阅',
    ],
  },
  'X3-remote-service-shrink': {
    name: 'RemoteService 瘦身至纯传输层',
    status: 'pending',
    estimate: '3d',
    priority: 'critical',
    steps: [
      '删除 event projection 逻辑 (runtimeCache, turnEndedTimers, eventQueue)',
      '删除 approval tracker 逻辑 (tracker approval tracking)',
      '删除 push/runtime broadcast (移至 event bus)',
      '删除 session.queued projection (移至 OutboxMirror)',
      '仅保留: relay connection management, rate limiting, device registry',
      '目标行数：2000 → 800',
    ],
  },
  'X4-event-bus-integration': {
    name: '建立统一事件总线',
    status: 'pending',
    estimate: '2d',
    priority: 'medium',
    steps: [
      '定义 SessionEvent / RaceEvent / TerminalEvent 等类型',
      'SessionManager 发布 committed envelopes',
      'Desktop renderer 订阅 events',
      'Mobile RPC 订阅 events (通过 RemoteModule)',
      '确保 early events 不被遗漏',
    ],
  },
  'X5-desktop-only-build-verification': {
    name: '验证 desktop-only 构建不再依赖 remote',
    status: 'pending',
    estimate: '1d',
    priority: 'critical',
    steps: [
      '在临时 worktree 删除 mobile/ + src/main/remote/',
      '运行 npm run typecheck:desktop',
      '运行 npm run pack:dir:desktop',
      '验证产物不含 remote chunk',
      '验证桌面功能完整可用',
    ],
  },
};

// Write task file
const taskFile = `# Phase X: 深度重构 - 彻底移除远程层业务逻辑\n
**目标**: 实现真正的架构解耦，使 fork 删除移动端后 core 无残留代码\n
## Critical Path\n
### X1. RpcHandler Extraction (3 days)\n
优先级：🔴 CRITICAL\n
现状：rpcHandler.ts 有 4700+ 行，混杂着:\n
  • prompt.send / enqueue / steerQueued (business logic)\n
  • settings.update (business logic)\n
  • queue operations (business logic)\n
  • 结果投影 (should be separate)\n
  \n
修复方案:\n
✅ 已创建：src/main/app/promptCommandService.ts (NEW)\n
⏳ 待创建：src/main/app/queueService.ts\n
⏳ 待创建：src/main/app/catalogService.ts\n
⏳ Refactor: rpcHandler.ts → 300 lines of pure adapter\n

### X2. Main Index Simplification (0.5 days)\n
优先级：🟡 HIGH\n
现状：index.ts 有 14 处 inline tap:\n
```typescript\n
race.setRemoteEmitter(...) // 直接调用\n
sessions.setEngineEventTap(...) // 直接调用\n
browser.setActionTap(...) // 直接调用\n
// ... etc\n
```\n
修复方案:\n
✅ 已有：composition roots (full.ts / desktop.ts)\n
⏳ 待实现：将所有 remote?.调用收进到 RemoteModule.start()/attachTaps()\n
⏳ 验证：Desktop-only build 不导入 remote 模块\n

### X3. RemoteService Shrink (3 days)\n
优先级：🔴 CRITICAL\n
现状：remoteService.ts 有 2000+ 行，混杂着:\n
  • connection management (should keep)\n
  • event projection (should move to event bus)\n
  • runtime cache (should use canonical store)\n
  • approval tracking (should use ApprovalStore)\n
  • push/broadcast (should move to event bus)\n
  \n
修复方案:\n
✅ 已有：remoteHost.ts interface\n
⏳ 待实现：separate concerns into focused modules\n
⏳ 目标：2000 → 800 lines\n

### X4. Event Bus Integration (2 days)\n
优先级：🟠 MEDIUM\n
目标：统一事件源，避免分散的 subscribe/tap\n
⏳ 待设计：event types and contracts\n
⏳ 待实现：SessionManager publishes events\n
⏳ 待实现：Desktop/Mobile subscribe separately\n

### X5. Desktop-Only Verification (1 day)\n
优先级：🔴 CRITICAL\n
验收标准：\n
1. 删除 mobile/ + src/main/remote/源码\n
2. npm run typecheck:desktop → PASS\n
3. npm run pack:dir:desktop → SUCCESS\n
4. 产物大小 < full build 60%\n
5. 桌面功能完整可用\n

## Progress Tracking\n
`;

Object.entries(tasks).forEach(([key, task]) => {
  taskFile += `\n### ${task.name} [${task.status.toUpperCase()}]\n
- Estimate: ${task.estimate}\n
- Priority: ${task.priority.toUpperCase()}\n
`;
  task.steps.forEach(step => {
    taskFile += `- ⬜ ${step}\n`;
  });
});

taskFile += `\n## Success Metrics\n
1. **Line Reduction**: RpcHandler 4700→1000, RemoteService 2000→800\n
2. **No Inline Calls**: main/index.ts 零 direct remote?.调用\n
3. **Desktop-Only Build**: Can delete mobile without touching core\n
4. **Clean Dependencies**: engine/application ← composition root (no remote)\n
5. **CI Gate**: desktop-only pipeline green on CI\n

---\n
*Created: 2026-10-30*\n
*Status: NOT STARTED - THIS IS THE MISSING LINK!*\n
`;

fs.writeFileSync(path.join(PHASE_X_ROOT, 'README.md'), taskFile);

console.log('Phase X Task List Created:');
console.log('-'.repeat(50));
console.log('Location:', PHASE_X_ROOT);
console.log('\nTasks Overview:');
Object.entries(tasks).forEach(([key, task]) => {
  console.log(`  ${key}: ${task.name} (${task.estimate})`);
});

console.log('\n' + '='.repeat(50));
console.log('CRITICAL INSIGHT:');
console.log('=' .repeat(50));
console.log('\n当前方案只做到了 Phase 1a (新增中性服务层)\n');
console.log('但真正的解耦需要 Phase X (移除原有侵入逻辑)!');
console.log('\n如果不执行 Phase X:\n');
console.log('❌ RpcHandler 仍有 4700+ 行业务逻辑');
console.log('❌ main/index.ts 仍有 14 处 remote?.调用');
console.log('❌ 删除 mobile 仍需修改核心代码');
console.log('❌ 只是加了封装层，不是真正解耦!\n');
console.log('建议立即开始 Phase X!\n');

process.exit(0);
