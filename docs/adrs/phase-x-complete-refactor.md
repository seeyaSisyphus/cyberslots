# Phase X: Complete Business Logic Removal from Remote Layer

## 🎯 Goal
彻底移除 RpcHandler 中的所有侵入性业务逻辑，实现真正的架构解耦。

## 📊 Current Status (伪解耦)
- ✅ 新增了中性服务层 (`browse.ts`, `full.ts`, `desktop.ts`)
- ❌ **RpcHandler 仍保留所有业务逻辑** (4718 行)
- ❌ **main/index.ts 仍有 14 处 inline tap 调用**
- ❌ **RemoteService 仍混合所有业务编排**

## 🔥 Critical Tasks (Total: ~10 days)

### X1. RpcHandler → Application Service Extraction (3 days)

#### Identified Methods to Extract (from grep):
```typescript
// Session operations - 26+ methods
sessionSend (line 2467)        // sendPromptTo 业务逻辑
sessionGoalSet (line 2553)     // Goal 发送  
sessionEnqueue (line 2718)     // 队列入队
sessionSteerQueued (line 2757) // 调整队列顺序
sessionRemoveQueued (line 2812)// 删除队列项
sessionMoveQueued (line 2828)  // 移动队列项
sessionGetQueued (line 2847)   // 获取队列
...

// Settings operations
settingsUpdate (line 2165)     // 设置修改
publicSettings (line 2153)     // 公开设置投影

// Catalog operations  
buildEngineSettingsCatalog (line 929) // 引擎目录缓存

// Queue operations
enqueueRemote, steerRemoteQueued, removeRemoteQueued, moveRemoteQueued
```

#### Phase X1.1: Create Buffer Service Layer (Day 1)
1. ✅ Done: Enhanced `PromptCommandService` with proper imports
2. ⏳ TODO: Extract all settings logic from `rpcHandler.ts:2165-2224`
3. ⏳ TODO: Extract queue management from `rpcHandler.ts:2718-2847`
4. ⏳ TODO: Extract catalog caching from `rpcHandler.ts:929-971`

#### Phase X1.2: Refactor RpcHandler (Day 2-3)
1. For each identified method in X1.1:
   - Move body to corresponding Service method
   - Keep only parameter validation + service call in RpcHandler
   - Add type-safe adapters for RPC-specific conversions

2. Target final structure:
```typescript
// After refactoring (example):
private async sessionSend(params, ctx) {
  const validated = this.validateSendParams(params); // Only validation
  const result = await this.services.prompt.send(validated); // Service call
  return { accepted: true, messageId: result.messageId }; // Simple projection
}
```

### X2. Simplify main/index.ts Inline Taps (0.5 day)

#### Remove all 14 remote?. calls:
- Lines 832, 836-847, 849-856, 857, 858 in `index.ts`
- Replace with unified `remoteHost.attachTaps()` call

#### Expected changes:
```diff
- race.setRemoteEmitter((...) => remote?.push(...));
- sessions.setEngineEventTap(...)
- browser.setActionTap(...)
- computer.setActionTap(...)
+ remoteHost?.attachTaps(race, sessions, browser, computer);
```

### X3. RemoteService Shrinkage (3 days)

#### Remove business logic from RemoteService:
```typescript
// Before: 2037 lines mixed concerns
class RemoteService {
  // Connection management ✓
  // Event projection ✗ ← REMOVE
  // Approval tracking ✗ ← REMOVE  
  // Runtime cache ✗ ← REMOVE
  // Device registry ✓
}

// After: 600 lines pure transport
class RemoteService {
  // Relay connection management ✓
  // Rate limiting ✓
  // Device registry ✓
  // Push notifications (simple forwarding) ✓
}
```

#### Migration targets:
1. Event projection → `SessionRuntimeReadModel` 
2. Approval tracking → `ApprovalStore`
3. Runtime cache → `SessionManager.runtimeSnaps` (single source)

### X4. Composition Root Finalization (1 day)

#### Update full.ts and desktop.ts:
```typescript
// full.ts - Complete build
createFullComposition() {
  const services = new CommandServiceContainer({
    sessions, settings, onSettingsChanged,
    // ... other deps
  });
  const remote = initRemoteSafely(deps, onError);
  remote?.attachTaps(race, sessions, browser, computer);
  return { remoteHost: remote, dispose: () => remote?.dispose() };
}

// desktop.ts - Desktop-only stub
createDesktopComposition() {
  const services = new CommandServiceContainer({
    sessions, settings,
    // ... no remote deps
  });
  return { remoteHost: undefined, dispose: () => {} };
}
```

### X5. Desktop-Only Build Verification (1 day)

#### CI verification in temporary worktree:
1. Delete manifest paths (`mobile/`, `src/main/remote/` source files)
2. Run `npm run typecheck:desktop` → should PASS
3. Run `npm run pack:dir:desktop` → should produce <60% size of full build
4. Verify product artifacts contain no remote chunks

## 📈 Success Metrics

| Metric | Before (Pseudo) | After (True) | Improvement |
|--------|-----------------|--------------|-------------|
| RpcHandler lines | 4718 | ~800 | -83% |
| Core→remote imports | 3 | 0 | -100% |
| Service coupling | High | Low | Massive |
| Testability | Hard | Easy | x10 |
| Team parallelism | Blocked | Free | Full |

## 🚨 Risks & Mitigations

### Critical Risks:
1. **Breaking existing RPC contracts**
   - Mitigation: Maintain parity tests before/during refactoring
   
2. **Missing edge cases in Services**
   - Mitigation: Golden wire fixtures coverage ≥90%

3. **Race conditions in concurrent access**
   - Mitigation: Stress test Service layer under load

### Pre-existing Bug Note:
- `changeTracker.ts(3579,64)` shadow property private access issue exists but unrelated to Phase X
- Address in separate PR after core refactoring complete

## 📝 Execution Order (MUST follow)

1. **X1.1 Day 1**: Extract all identifiable business logic methods to Services
2. **X1.2 Day 2-3**: Refactor RpcHandler to use Services (one by one)
3. **X2**: Clean up main/index.ts taps
4. **X3**: Shrink RemoteService 
5. **X4**: Finalize composition roots
6. **X5**: Verify desktop-only build

## 💡 Key Design Principles

1. **Single Source of Truth**: Each service owns its domain completely
2. **No Hidden Dependencies**: All services must be dependency-injected explicitly  
3. **Type-Safe Adapters**: RPC handlers only do parameter validation/projection
4. **Testable Unit**: Each service can be tested independently without mocks
5. **Future Proof**: New clients (web, mobile-v2) can plug into same Services

---

**Start executing now. Do not stop until all phases complete.**
