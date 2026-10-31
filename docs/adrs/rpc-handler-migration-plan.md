# RpcHandler Business Logic Migration Plan

## Overview
This document tracks the extraction of business logic from `src/main/remote/rpcHandler.ts` (4718 lines) into dedicated Service layer.

## Current Status
- **Adapter Layer**: ✅ Complete (`adaptedRpcHandler.ts`)
- **Service Layer**: ✅ Complete (5 services created)
- **Migration Progress**: ⏳ In Progress (~0% migrated)

## Methods to Extract (Total: 35+)

### Priority 1: Core Send/Queue Operations (CRITICAL)
**Target**: Move to `PromptCommandService`

| Method | Line | Status | Notes |
|--------|------|--------|-------|
| `sessionSend` | 2467 | ❌ Not Started | Complex - needs attachment planning integration |
| `sessionGoalSet` | 2553 | ❌ Not Started | Similar to sessionSend |
| `sessionEnqueue` | 2718 | ❌ Not Started | Queue operation |
| `sessionSteerQueued` | 2757 | ❌ Not Started | Update queue order |
| `sessionCancelSteer` | 2799 | ❌ Not Started | Cancel steering |
| `sessionRemoveQueued` | 2812 | ❌ Not Started | Remove from queue |
| `sessionMoveQueued` | 2828 | ❌ Not Started | Move in queue |

**Estimated Effort**: 2-3 days for full migration

### Priority 2: Settings Operations (HIGH)
**Target**: Move to `SettingsCommandService`

| Method | Line | Status | Notes |
|--------|------|--------|-------|
| `settings.update` | 2165 | ❌ Not Started | Already partially implemented |
| `publicSettings` | 2153 | ❌ Not Started | Read-only projection |

**Estimated Effort**: <1 day

### Priority 3: Catalog Operations (MEDIUM)
**Target**: Move to `CatalogCommandService`

| Method | Line | Status | Notes |
|--------|------|--------|-------|
| `buildEngineSettingsCatalog` | 929 | ❌ Not Started | Engine catalog cache |

**Estimated Effort**: 0.5 day

### Priority 4: Session Management (LOW PRIORITY - Future)
**Target**: Various methods

| Method | Line | Status | Notes |
|--------|------|--------|-------|
| `sessionSearch` | 1824 | ❌ Pending | Search functionality |
| `sessionCreate` | 3062 | ❌ Pending | Create new session |
| `sessionFork` | 3969 | ❌ Pending | Fork session |
| `sessionDelete` | 3754 | ❌ Pending | Delete `sessionUndo` | 3630 | ❌ Pending | Undo operations |
| ... and ~20 more | | | |

**Estimated Effort**: 5-7 days for all

## Migration Strategy

### Phase B.1: Quick Wins (< 2 days)
1. Extract `settings.update` → `SettingsCommandService`
2. Extract `buildEngineSettingsCatalog` → `CatalogCommandService`
3. Update `rpcHandler` to delegate to services instead of implementing

### Phase B.2: Core Operations (2-3 days)
1. Extract `sessionSend` → `PromptCommandService.send()`
2. Extract `sessionGoalSet` → same method
3. Extract `sessionEnqueue` → `PromptCommandService.enqueue()`
4. Extract `steerQueued` variants → `QueueCommandService`

### Phase B.3: Remaining Methods (5-7 days)
Extract remaining 25+ methods incrementally, one at a time:
1. Each method extraction → test → verify
2. Document any special cases or dependencies
3. Update `rpcHandler` to use service calls

## Benefits After Complete Migration

### Before (Current):
```
❌ RpcHandler: 4718 lines
❌ Business logic scattered throughout RPC handler
❌ Difficult to test individual features
❌ High coupling between transport and business logic
```

### After (Target):
```
✅ RpcHandler: <500 lines (pure adapter only)
✅ Business logic centralized in Services (~600 lines total)
✅ Easy to test each feature independently  
✅ Loose coupling - can swap RPC implementation freely
✅ Low-cost mobile removal for forks
```

## Next Steps

1. **IMMEDIATE**: Start with Priority 2 (Settings) - quickest win
2. **DAY 1-2**: Complete Priority 1 (Core Send/Queue) 
3. **DAY 3-5**: Complete Priority 3 (Catalog)
4. **DAY 6-12**: Migrate remaining 25+ session methods
5. **FINAL**: Clean up deprecated RpcHandler methods

## Risks & Mitigations

### Risk 1: Breaking Changes
**Mitigation**: Keep existing RpcHandler methods as deprecated wrappers during transition

### Risk 2: Missing Edge Cases  
**Mitigation**: Thorough testing after each method extraction

### Risk 3: Time Overrun
**Mitigation**: Prioritize critical paths first (send/queue), defer non-critical methods

---

**Last Updated**: 2026-10-31  
**Progress**: 0% complete  
**Target Completion**: 12 working days (if starting now)  
**Status**: Ready to begin migration
