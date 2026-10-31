/**
 * Phase X: 彻底移除远程层的侵入性业务逻辑 - 任务清单生成器
 */

const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const PHASE_X_ROOT = path.join(ROOT, 'scripts', 'phase-x-removal.md');

const content = `# Phase X: 深度重构 - 彻底移除远程层业务逻辑

**目标**: 实现真正的架构解耦，使 fork 删除移动端后 core 无残留代码!

## 🚨 CRITICAL INSIGHT

当前方案只做到了 Phase 1a (新增中性服务层)，但**真正的解耦需要 Phase X**!

如果不执行 Phase X:
❌ RpcHandler 仍有 4700+ 行业务逻辑
❌ main/index.ts 仍有 14 处 remote?.调用  
❌ 删除 mobile 仍需修改核心代码
❌ 只是加了封装层，不是真正解耦!

## Critical Path Tasks

### X1. RpcHandler Extraction (3 days) [PRIORITY: 🔴 CRITICAL]

现状：rpcHandler.ts 有 4700+ 行，混杂着:
  • prompt.send / enqueue / steerQueued (business logic)
  • settings.update (business logic)  
  • queue operations (business logic)
  • 结果投影 (should be separate)

✅ 已创建：src/main/app/promptCommandService.ts (NEW)
⏳ 待创建：src/main/app/queueService.ts
⏳ 待创建：src/main/app/catalogService.ts  
⏳ Refactor: rpcHandler.ts → 1000 lines of pure adapter

Steps:
- [ ] Extract send/enqueue/steer to PromptCommandService
- [ ] Extract settings to SettingsCommandService (already done in phase 2a)
- [ ] Extract queue operations to QueueService  
- [ ] Remove all session.* calls from rpcHandler
- [ ] Keep only: validate params → call service → project result

### X2. Main Index Simplification (0.5 days) [PRIORITY: 🟡 HIGH]

现状：index.ts 有 14 处 inline tap:
```typescript
race.setRemoteEmitter((raceId, event) => remote?.push(...))
sessions.setEngineEventTap(...)
browser.setActionTap(...)
// ... 14 total inline calls
```

⏳ 待实现：将所有 remote?.调用收进到 RemoteModule.start()/attachTaps()
⏳ 验证：Desktop-only build 不导入 remote 模块

Steps:
- [ ] Delete all inline tap registrations
- [ ] Call remote.attachTaps(race, sessions, browser, computer, notifications)
- [ ] Move to composition root for clean dependency injection

### X3. RemoteService Shrink (3 days) [PRIORITY: 🔴 CRITICAL]

现状：remoteService.ts 有 2000+ 行，混杂着:
  • connection management (should keep)
  • event projection (should move to event bus)
  • runtime cache (should use canonical store)
  • approval tracking (should use ApprovalStore)
  • push/broadcast (should move to event bus)

✅ 已有：remoteHost.ts interface
⏳ 待实现：separate concerns into focused modules

Target: 2000 lines → 800 lines

Steps:
- [ ] Extract event projection to EventBus module
- [ ] Extract approval tracking to ApprovalStore  
- [ ] Extract runtime cache to SessionRuntimeReadModel
- [ ] Keep only: relay connections, rate limiting, device registry

### X4. Event Bus Integration (2 days) [PRIORITY: 🟠 MEDIUM]

目标：统一事件源，避免分散的 subscribe/tap

Steps:
- [ ] Define SessionEvent / RaceEvent / TerminalEvent types
- [ ] Make SessionManager publish committed envelopes
- [ ] Desktop renderer subscribes events separately
- [ ] Mobile RPC subscribes events via RemoteModule
- [ ] Ensure early events not lost

### X5. Desktop-Only Verification (1 day) [PRIORITY: 🔴 CRITICAL]

验收标准:
1. 删除 mobile/ + src/main/remote/源码
2. npm run typecheck:desktop → PASS
3. npm run pack:dir:desktop → SUCCESS
4. 产物大小 < full build 60%
5. 桌面功能完整可用

## Success Metrics

1. **Line Reduction**: RpcHandler 4700→1000, RemoteService 2000→800
2. **No Inline Calls**: main/index.ts 零 direct remote?.调用
3. **Desktop-Only Build**: Can delete mobile without touching core
4. **Clean Dependencies**: engine/application ← composition root (no remote)
5. **CI Gate**: desktop-only pipeline green on CI

---
*Created: 2026-10-30*
*Status: NOT STARTED - THIS IS THE MISSING LINK!*
`;

fs.writeFileSync(PHASE_X_ROOT, content);
console.log('Phase X Task List Created:', PHASE_X_ROOT);
